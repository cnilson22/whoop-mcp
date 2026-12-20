import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import { WhoopError } from "./errors";
import { dailyReadiness, weeklyTrends } from "./summaries";
import type { WhoopClient } from "./whoop";

const annotations = { readOnlyHint: true, openWorldHint: true };

const timeHelp = "ISO 8601 date (2026-12-01, meaning 00:00 UTC) or date-time with offset";
const collectionInput = {
	start: z.string().optional().describe(`Return records from this time on, inclusive. ${timeHelp}`),
	end: z
		.string()
		.optional()
		.describe(`Return records before this time, exclusive; default now. ${timeHelp}`),
	limit: z
		.number()
		.int()
		.min(1)
		.max(25)
		.optional()
		.describe("Records per page, 1-25 (default 10). Ignored with fetch_all"),
	next_token: z.string().optional().describe("next_token from the previous response"),
	fetch_all: z
		.boolean()
		.optional()
		.describe("Follow every page, up to 500 records. If more remain, next_token is returned"),
};
type CollectionInput = z.infer<z.ZodObject<typeof collectionInput>>;

const cycleId = z.number().int().positive();
// guid, not uuid: accept any UUID-shaped id without judging its version bits.
const activityId = z.guid();

const Instant = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);

function instant(name: string, value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	if (!Instant.safeParse(value).success) {
		throw new WhoopError("invalid_input", `${name} is not valid. Use an ${timeHelp}.`);
	}
	return new Date(value).toISOString();
}

function collection(whoop: WhoopClient, path: string, input: CollectionInput) {
	const { fetch_all, limit, next_token } = input;
	const start = instant("start", input.start);
	const end = instant("end", input.end);
	if (start && start >= (end ?? new Date(Date.now()).toISOString())) {
		throw new WhoopError("invalid_input", "start must be before end (end defaults to now).");
	}
	return fetch_all
		? whoop.all(path, { start, end, next_token })
		: whoop.page(path, { start, end, next_token, limit });
}

/** Runs a tool body, returning compact JSON or a structured error the model can act on. */
async function respond(body: () => Promise<unknown>): Promise<CallToolResult> {
	try {
		return { content: [{ type: "text", text: JSON.stringify(await body()) }] };
	} catch (error) {
		const known = error instanceof WhoopError;
		if (!known) console.error("Tool failed", error);
		const payload = known
			? error
			: { error: { code: "internal_error", message: "The server failed unexpectedly." } };
		return { isError: true, content: [{ type: "text", text: JSON.stringify(payload) }] };
	}
}

export function createServer(whoop: WhoopClient): McpServer {
	const server = new McpServer(
		{ name: "whoop-mcp", version: "1.0.0" },
		{
			instructions:
				"Read-only WHOOP data for one person. Start with get_daily_readiness or get_weekly_trends; " +
				"they are compact. Use the other tools for raw records. Durations ending in _milli are milliseconds.",
		},
	);

	server.registerTool(
		"get_daily_readiness",
		{
			description:
				"Compact readiness snapshot for the current WHOOP day: recovery, HRV, resting heart rate, SpO2, skin temperature, sleep performance, stages and need, day strain, and workouts from the last 48 hours. Missing parts are null and explained in notes.",
			annotations,
		},
		() => respond(() => dailyReadiness(whoop)),
	);

	server.registerTool(
		"get_weekly_trends",
		{
			description:
				"Average, minimum and maximum of recovery, HRV, resting heart rate, sleep and strain over recent days, plus workout volume and one row per day (oldest first).",
			inputSchema: {
				days: z.number().int().min(1).max(90).default(7).describe("Days to cover, 1-90"),
			},
			annotations,
		},
		({ days }) => respond(() => weeklyTrends(whoop, days)),
	);

	server.registerTool(
		"get_user_profile",
		{ description: "The WHOOP user's id, name and email.", annotations },
		() => respond(() => whoop.get("/v2/user/profile/basic")),
	);

	server.registerTool(
		"get_body_measurement",
		{ description: "Height (m), weight (kg) and maximum heart rate.", annotations },
		() => respond(() => whoop.get("/v2/user/measurement/body")),
	);

	server.registerTool(
		"get_cycles",
		{
			description:
				"Physiological cycles (WHOOP days) with day strain, energy and heart rate, newest first.",
			inputSchema: collectionInput,
			annotations,
		},
		(input) => respond(async () => collection(whoop, "/v2/cycle", input)),
	);

	server.registerTool(
		"get_cycle_by_id",
		{ description: "One cycle.", inputSchema: { cycle_id: cycleId }, annotations },
		({ cycle_id }) => respond(() => whoop.get(`/v2/cycle/${cycle_id}`)),
	);

	server.registerTool(
		"get_recovery",
		{
			description:
				"Recovery scores with HRV, resting heart rate, SpO2 and skin temperature, newest first. With cycle_id, only that cycle's recovery.",
			inputSchema: {
				cycle_id: cycleId.optional().describe("Return this cycle's recovery; ignores the rest"),
				...collectionInput,
			},
			annotations,
		},
		({ cycle_id, ...input }) =>
			respond(async () =>
				cycle_id === undefined
					? collection(whoop, "/v2/recovery", input)
					: whoop.get(`/v2/cycle/${cycle_id}/recovery`),
			),
	);

	server.registerTool(
		"get_sleep",
		{
			description:
				"Sleeps and naps with stages, sleep need, performance, efficiency and respiratory rate, newest first. With cycle_id, only that cycle's sleep.",
			inputSchema: {
				cycle_id: cycleId.optional().describe("Return this cycle's sleep; ignores the rest"),
				...collectionInput,
			},
			annotations,
		},
		({ cycle_id, ...input }) =>
			respond(async () =>
				cycle_id === undefined
					? collection(whoop, "/v2/activity/sleep", input)
					: whoop.get(`/v2/cycle/${cycle_id}/sleep`),
			),
	);

	server.registerTool(
		"get_sleep_by_id",
		{ description: "One sleep or nap.", inputSchema: { sleep_id: activityId }, annotations },
		({ sleep_id }) => respond(() => whoop.get(`/v2/activity/sleep/${sleep_id}`)),
	);

	server.registerTool(
		"get_workouts",
		{
			description:
				"Workouts with sport, strain, heart rate, zone durations, energy and distance, newest first.",
			inputSchema: collectionInput,
			annotations,
		},
		(input) => respond(async () => collection(whoop, "/v2/activity/workout", input)),
	);

	server.registerTool(
		"get_workout_by_id",
		{ description: "One workout.", inputSchema: { workout_id: activityId }, annotations },
		({ workout_id }) => respond(() => whoop.get(`/v2/activity/workout/${workout_id}`)),
	);

	return server;
}
