import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { profile } from "./fixtures";
import { AUTH, connect, mockWhoop, ORIGIN, rpc, send } from "./helpers";

afterEach(() => vi.restoreAllMocks());

const TOOLS = [
	"get_body_measurement",
	"get_cycle_by_id",
	"get_cycles",
	"get_daily_readiness",
	"get_recovery",
	"get_sleep",
	"get_sleep_by_id",
	"get_user_profile",
	"get_weekly_trends",
	"get_workout_by_id",
	"get_workouts",
];

describe("MCP Streamable HTTP", () => {
	it("round-trips initialize, tools/list and tools/call with the official client", async () => {
		await connect(1, Date.now() + 3_600_000);
		mockWhoop({ "GET /v2/user/profile/basic": profile });
		const client = new Client({ name: "test", version: "1.0.0" });
		await client.connect(
			new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
				requestInit: { headers: AUTH },
				fetch: (url, init) => send(new URL(url).pathname, init as Parameters<typeof send>[1]),
			}),
		);
		expect(client.getServerVersion()).toMatchObject({ name: "whoop-mcp" });

		const { tools } = await client.listTools();
		expect(tools.map((tool) => tool.name).sort()).toEqual(TOOLS);
		for (const tool of tools) {
			expect(tool.description).toBeTruthy();
			expect(tool.annotations?.readOnlyHint).toBe(true);
		}

		const result = await client.callTool({ name: "get_user_profile", arguments: {} });
		expect(result.content).toEqual([{ type: "text", text: JSON.stringify(profile) }]);
		await client.close();
	});

	it("answers a raw initialize with plain JSON and no session", async () => {
		const response = await rpc("initialize", {
			protocolVersion: "2025-06-18",
			capabilities: {},
			clientInfo: { name: "raw", version: "1" },
		});
		expect(response.headers.get("Content-Type")).toContain("application/json");
		expect(response.headers.get("Mcp-Session-Id")).toBeNull();
		expect(await response.json()).toMatchObject({
			result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } },
		});
	});

	it("returns 404 for unknown paths", async () => {
		expect((await send("/")).status).toBe(404);
	});
});
