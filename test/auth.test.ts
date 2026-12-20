import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { AUTH, ORIGIN, rpc, send } from "./helpers";

afterEach(() => vi.restoreAllMocks());

describe("MCP bearer auth", () => {
	it.each([
		["missing", {}],
		["wrong", { Authorization: "Bearer nope" }],
		["a prefix of the real token", { Authorization: "Bearer test-mcp-toke" }],
		["the wrong scheme", { Authorization: "Basic test-mcp-token" }],
		["empty", { Authorization: "Bearer " }],
	])("rejects a token that is %s", async (_, headers) => {
		const response = await rpc("tools/list", {}, headers as Record<string, string>);
		expect(response.status).toBe(401);
		expect(response.headers.get("WWW-Authenticate")).toContain("Bearer");
		expect(await response.text()).not.toContain("get_cycles");
	});

	it("accepts the valid token", async () => {
		expect((await rpc("tools/list", {})).status).toBe(200);
	});

	it("checks auth before the HTTP method, and offers no GET stream", async () => {
		expect((await send("/mcp")).status).toBe(401);
		const response = await send("/mcp", { headers: AUTH });
		expect(response.status).toBe(405);
		expect(response.headers.get("Allow")).toBe("POST");
	});

	it("rejects everything when MCP_AUTH_TOKEN is not configured", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const request = new Request<unknown, IncomingRequestCfProperties>(`${ORIGIN}/mcp`, {
			method: "POST",
			headers: { Authorization: "Bearer undefined" },
		});
		const unset = { ...env, MCP_AUTH_TOKEN: undefined as unknown as string };
		expect((await worker.fetch(request, unset, createExecutionContext())).status).toBe(401);
	});
});
