import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { CollectionParams, WhoopClient } from "../whoop/client";
import { logError, WhoopApiError, WhoopValidationError } from "../whoop/errors";
import { buildDailyReadiness, buildWeeklyTrends } from "../whoop/summaries";

const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

const collectionShape = {
  start: z
    .string()
    .optional()
    .describe("Include records from this time (inclusive). ISO-8601 date (midnight UTC) or timestamp with offset."),
  end: z
    .string()
    .optional()
    .describe("Include records before this time (exclusive). Same format as start. Defaults to now."),
  limit: z.number().int().min(1).max(25).optional().describe("Records per page, 1-25. WHOOP defaults to 10."),
  next_token: z.string().min(1).optional().describe("The next_token from a previous response, to continue from there."),
  fetch_all: z
    .boolean()
    .optional()
    .describe("Follow next_token automatically for up to 20 pages. Can be large; set start and end.")
};
const collectionSchema = z.strictObject(collectionShape);
const noInput = z.strictObject({});
const cycleId = z
  .number()
  .int()
  .refine((id) => id !== 0, "must be a non-zero integer")
  .describe("Numeric WHOOP cycle ID, from get_cycles. A non-zero integer; may be negative.");

async function respond(load: () => Promise<object>): Promise<CallToolResult> {
  try {
    const payload = await load();
    return {
      content: [{ type: "text", text: JSON.stringify(payload) }],
      structuredContent: payload
    };
  } catch (error) {
    if (!(error instanceof WhoopApiError)) logError("unexpected_tool_failure", error);
    const failure =
      error instanceof WhoopApiError
        ? error
        : new WhoopApiError("internal_error", "The WHOOP server hit an unexpected error. Retry shortly.", { status: 500 });
    return { isError: true, content: [{ type: "text", text: JSON.stringify(failure.toStructuredPayload()) }] };
  }
}

export function createWhoopMcpServer(client: WhoopClient): McpServer {
  const server = new McpServer(
    { name: "whoop-mcp", version: "1.0.0" },
    {
      instructions:
        "Read-only WHOOP data for one user. Prefer get_daily_readiness and get_weekly_trends; use the other tools for raw records."
    }
  );

  server.registerTool(
    "get_user_profile",
    { title: "User profile", description: "Get the WHOOP user's name, email and user ID.", inputSchema: noInput, annotations },
    () => respond(() => client.getUserProfile())
  );

  server.registerTool(
    "get_body_measurement",
    {
      title: "Body measurements",
      description: "Get height (m), weight (kg) and max heart rate (bpm).",
      inputSchema: noInput,
      annotations
    },
    () => respond(() => client.getBodyMeasurement())
  );

  server.registerTool(
    "get_cycles",
    {
      title: "List cycles",
      description:
        "List physiological cycles (WHOOP days) with day strain, energy and heart rate, newest first. A cycle without an end is in progress.",
      inputSchema: collectionSchema,
      annotations
    },
    (params) => respond(() => client.getCycles(params))
  );

  server.registerTool(
    "get_cycle_by_id",
    {
      title: "Get cycle",
      description: "Get one physiological cycle by ID.",
      inputSchema: z.strictObject({ cycle_id: cycleId }),
      annotations
    },
    ({ cycle_id }) => respond(() => client.getCycleById(cycle_id))
  );

  server.registerTool(
    "get_recovery",
    {
      title: "Recovery",
      description:
        "List recoveries (score, HRV, resting heart rate, SpO2, skin temperature), newest first. Pass only cycle_id to get the recovery for one cycle.",
      inputSchema: z.strictObject({
        cycle_id: cycleId.optional().describe("Return only this cycle's recovery. A non-zero integer; may be negative. Do not combine with other parameters."),
        ...collectionShape
      }),
      annotations
    },
    ({ cycle_id, ...params }) =>
      respond(async () => {
        if (cycle_id === undefined) return client.getRecovery(params satisfies CollectionParams);
        if (Object.values(params).some((value) => value !== undefined)) {
          throw new WhoopValidationError("'cycle_id' cannot be combined with start, end, limit, next_token or fetch_all.");
        }
        return client.getCycleRecovery(cycle_id);
      })
  );

  server.registerTool(
    "get_sleep",
    {
      title: "List sleeps",
      description: "List sleeps and naps with stages, sleep need and performance, newest first. Durations are in milliseconds.",
      inputSchema: collectionSchema,
      annotations
    },
    (params) => respond(() => client.getSleep(params))
  );

  server.registerTool(
    "get_sleep_by_id",
    {
      title: "Get sleep",
      description: "Get one sleep or nap by ID.",
      inputSchema: z.strictObject({ sleep_id: z.string().describe("WHOOP v2 sleep UUID, from get_sleep or get_recovery.") }),
      annotations
    },
    ({ sleep_id }) => respond(() => client.getSleepById(sleep_id))
  );

  server.registerTool(
    "get_workouts",
    {
      title: "List workouts",
      description: "List workouts with sport, strain, heart rate, zones and distance, newest first.",
      inputSchema: collectionSchema,
      annotations
    },
    (params) => respond(() => client.getWorkouts(params))
  );

  server.registerTool(
    "get_workout_by_id",
    {
      title: "Get workout",
      description: "Get one workout by ID.",
      inputSchema: z.strictObject({ workout_id: z.string().describe("WHOOP v2 workout UUID, from get_workouts.") }),
      annotations
    },
    ({ workout_id }) => respond(() => client.getWorkoutById(workout_id))
  );

  server.registerTool(
    "get_daily_readiness",
    {
      title: "Daily readiness",
      description:
        "Compact snapshot of the latest WHOOP day: recovery and zone, HRV, resting heart rate, SpO2, skin temperature, sleep, day strain and workouts. Read notes for missing or unscored data.",
      inputSchema: noInput,
      annotations
    },
    () => respond(() => buildDailyReadiness(client))
  );

  server.registerTool(
    "get_weekly_trends",
    {
      title: "Weekly trends",
      description:
        "Average, min and max for recovery, HRV, resting heart rate, sleep and strain, plus workout volume and a day-by-day table, over 1-90 days.",
      inputSchema: z.strictObject({
        days: z.number().int().min(1).max(90).optional().describe("Days to cover, 1-90. Defaults to 7."),
        end_date: z
          .string()
          .optional()
          .describe("Last day to include, in the user's local time: ISO-8601 date, or timestamp with offset (the local day containing it). Defaults to today.")
      }),
      annotations
    },
    (options) => respond(() => buildWeeklyTrends(client, options))
  );

  return server;
}
