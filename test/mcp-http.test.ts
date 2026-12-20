import { beforeEach, describe, expect, it, vi } from "vitest";
import { createWorkerHandler } from "../src/index";
import { makeHistory, userProfile } from "./fixtures/whoop";
import { FakeWhoop } from "./helpers/fake-whoop";
import { createEnv, ctx, MCP_TOKEN } from "./helpers/mock-kv";

interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}
interface RpcMessage {
  id?: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

let whoop: FakeWhoop;
let send: (init: RequestInit) => Promise<Response>;
let post: (body: unknown, headers?: Record<string, string>) => Promise<Response>;

beforeEach(() => {
  whoop = new FakeWhoop();
  Object.assign(whoop, makeHistory(10, Date.now()));
  const { env, kv } = createEnv();
  kv.seedTokens();
  const worker = createWorkerHandler({ fetch: whoop.fetch });
  send = (init) => worker.fetch(new Request("https://mcp.test/mcp", init), env, ctx);
  post = (body, headers = {}) =>
    send({
      method: "POST",
      headers: {
        Authorization: `Bearer ${MCP_TOKEN}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...headers
      },
      body: JSON.stringify(body)
    });
});

/** Both protocol eras must answer in plain JSON, never SSE. */
async function readRpc(response: Response): Promise<RpcMessage> {
  expect(response.headers.get("Content-Type")).toContain("application/json");
  return response.json();
}

const PROTOCOL = "2025-11-25";
const MODERN = "2026-07-28";

async function legacy(method: string, params: object = {}): Promise<RpcMessage> {
  const response = await post({ jsonrpc: "2.0", id: 1, method, params }, { "MCP-Protocol-Version": PROTOCOL });
  expect(response.status).toBe(200);
  return readRpc(response);
}

async function modern(method: string, params: object = {}, name?: string): Promise<RpcMessage> {
  const response = await post(
    {
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MODERN,
          "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": {}
        }
      }
    },
    { "MCP-Protocol-Version": MODERN, "Mcp-Method": method, ...(name && { "Mcp-Name": name }) }
  );
  return readRpc(response);
}

const callTool = async (name: string, args: object = {}) =>
  (await legacy("tools/call", { name, arguments: args })).result as unknown as ToolResult;

const TOOLS = [
  "get_user_profile",
  "get_body_measurement",
  "get_cycles",
  "get_cycle_by_id",
  "get_recovery",
  "get_sleep",
  "get_sleep_by_id",
  "get_workouts",
  "get_workout_by_id",
  "get_daily_readiness",
  "get_weekly_trends"
];

describe("MCP over Streamable HTTP", () => {
  it("completes initialize, initialized, tools/list and tools/call", async () => {
    const init = await readRpc(
      await post({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "test", version: "1" } }
      })
    );
    expect(init.result).toMatchObject({ protocolVersion: PROTOCOL, serverInfo: { name: "whoop-mcp", version: "1.0.0" } });

    const initialized = await post(
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { "MCP-Protocol-Version": PROTOCOL }
    );
    expect(initialized.status).toBe(202);

    const tools = (await legacy("tools/list")).result!.tools as {
      name: string;
      title: string;
      description: string;
      annotations: object;
      inputSchema: { additionalProperties: boolean; properties?: Record<string, { description?: string }> };
    }[];
    expect(tools.map((tool) => tool.name)).toEqual(TOOLS);
    for (const tool of tools) {
      expect(tool.title && tool.description).toBeTruthy();
      expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });
      expect(tool.inputSchema.additionalProperties).toBe(false);
      for (const property of Object.values(tool.inputSchema.properties ?? {})) expect(property.description).toBeTruthy();
    }

    const profile = await callTool("get_user_profile");
    expect(profile.structuredContent).toEqual(userProfile);
    expect(profile.content).toEqual([{ type: "text", text: JSON.stringify(userProfile) }]);
  });

  it("serves the 2026-07-28 protocol from the same endpoint", async () => {
    expect((await modern("tools/list")).result!.tools).toHaveLength(TOOLS.length);
    const call = await modern("tools/call", { name: "get_cycle_by_id", arguments: { cycle_id: 1000 } }, "get_cycle_by_id");
    expect(call.result).toMatchObject({ structuredContent: { id: 1000 } });
  });

  it.each(["GET", "DELETE", "PUT"])("answers %s with 405 and Allow: POST", async (method) => {
    const response = await send({ method, headers: { Authorization: `Bearer ${MCP_TOKEN}`, Accept: "text/event-stream" } });
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("POST");
  });

  it("enforces Accept and Content-Type for 2025-era clients", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const body = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    expect((await post(body, { Accept: "application/json" })).status).toBe(406);
    expect((await post(body, { "Content-Type": "text/plain" })).status).toBe(415);
  });

  it("runs every data tool", async () => {
    const args: Record<string, object> = {
      get_cycle_by_id: { cycle_id: 1000 },
      get_sleep_by_id: { sleep_id: whoop.sleeps[0]!.id },
      get_workout_by_id: { workout_id: whoop.workouts[0]!.id }
    };
    const expected: Record<string, object> = {
      get_user_profile: { first_name: "John", last_name: "Smith", email: "jsmith123@whoop.com" },
      get_body_measurement: { height_meter: 1.8288, weight_kilogram: 90.7185, max_heart_rate: 200 },
      get_cycles: { count: 10, records: [{ id: 1000, score: { strain: 10 } }, ...Array<unknown>(9).fill(expect.anything())] },
      get_cycle_by_id: { id: 1000, score: { strain: 10, kilojoule: 8000 } },
      get_recovery: {
        count: 10,
        records: [{ cycle_id: 1000, score: { recovery_score: 50, hrv_rmssd_milli: 31.813562 } }, ...Array<unknown>(9).fill(expect.anything())]
      },
      get_sleep: { count: 10 },
      get_sleep_by_id: { nap: false, score: { sleep_performance_percentage: 98 } },
      get_workouts: { count: 10 },
      get_workout_by_id: { sport_name: "running", score: { strain: 8.2463 } },
      get_daily_readiness: { recovery: { score: 50, zone: "yellow" }, sleep: { asleep_min: 450 }, cycle: { day_strain: 10 } },
      get_weekly_trends: { sleep_hours: { avg: 7.5 }, rhr_bpm: { avg: 64 } }
    };
    for (const name of TOOLS) {
      const result = await callTool(name, args[name]);
      expect(result.isError, name).toBeFalsy();
      expect(result.structuredContent, name).toMatchObject(expected[name]!);
      expect(JSON.parse(result.content[0]!.text), name).toEqual(result.structuredContent);
    }
  });

  it("routes get_recovery by cycle or as a collection, but not both", async () => {
    expect((await callTool("get_recovery", { cycle_id: 999 })).structuredContent).toMatchObject({ cycle_id: 999 });
    expect((await callTool("get_recovery", { limit: 3 })).structuredContent).toMatchObject({ count: 3, next_token: "page-3" });
    const both = await callTool("get_recovery", { cycle_id: 999, limit: 3 });
    expect(both.isError).toBe(true);
    expect(both.content[0]!.text).toContain("invalid_request");
  });

  it.each([-2132150721, -2134674130])("accepts negative cycle ID %i in every tool that uses one", async (id) => {
    whoop.cycles[0]!.id = id;
    whoop.recoveries[0]!.cycle_id = id;
    whoop.sleeps[0]!.cycle_id = id;
    expect((await callTool("get_cycle_by_id", { cycle_id: id })).structuredContent).toMatchObject({ id });
    expect((await callTool("get_recovery", { cycle_id: id })).structuredContent).toMatchObject({ cycle_id: id });
    expect((await callTool("get_daily_readiness")).structuredContent).toMatchObject({ cycle: { id }, recovery: { score: 50 } });
  });

  it.each([0, 1.5, -1.5, "abc", "", "-2132150721", null, 2 ** 53, -(2 ** 53)])("rejects cycle ID %j without calling WHOOP", async (id) => {
    for (const name of ["get_cycle_by_id", "get_recovery"]) {
      expect((await callTool(name, { cycle_id: id })).isError, name).toBe(true);
    }
    expect(whoop.apiCalls).toHaveLength(0);
  });

  it("rejects unauthenticated calls before MCP", async () => {
    const response = await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { Authorization: "Bearer nope" });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: "unauthorized" } });
  });

  it("returns tool failures as structured isError results", async () => {
    const range = await callTool("get_sleep", { start: "2026-02-01", end: "2026-01-01" });
    expect(range.isError).toBe(true);
    expect(JSON.parse(range.content[0]!.text)).toMatchObject({ error: { code: "invalid_request", status: 400 } });

    expect((await callTool("get_weekly_trends", { days: 91 })).isError).toBe(true);
    expect((await callTool("get_cycles", { unknown: 1 })).isError).toBe(true);

    whoop.override = () => new Response("", { status: 429, headers: { "Retry-After": "42" } });
    for (const name of ["get_cycles", "get_daily_readiness", "get_weekly_trends"]) {
      const limited = await callTool(name);
      expect(limited.isError).toBe(true);
      expect(JSON.parse(limited.content[0]!.text)).toMatchObject({
        error: { code: "whoop_rate_limited", status: 429, retry_after_seconds: 42 }
      });
    }
  });
});
