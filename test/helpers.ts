import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { vi } from "vitest";
import worker from "../src/index";
import { NOW } from "./fixtures";

export const ORIGIN = "https://whoop-mcp.example.workers.dev";
export const AUTH = { Authorization: "Bearer test-mcp-token" };

type Handler = (request: Request) => Response | Promise<Response>;

/**
 * Replaces the network with a fake WHOOP. Routes are keyed by "METHOD /path" and receive the real
 * request; anything unrouted returns 404. Returns every request that was sent.
 */
export function mockWhoop(routes: Record<string, unknown | Handler>): Request[] {
	const calls: Request[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const request = new Request(input as RequestInfo, init as RequestInit);
		calls.push(request.clone() as Request);
		const { origin, pathname } = new URL(request.url);
		if (origin !== "https://api.prod.whoop.com") throw new Error(`Unexpected host ${origin}`);
		const route = routes[`${request.method} ${pathname.replace("/developer", "")}`];
		if (route === undefined) return new Response(null, { status: 404 });
		return typeof route === "function" ? route(request) : Response.json(route);
	});
	return calls;
}

export const TOKEN_ROUTE = "POST /oauth/oauth2/token";
export const tokenResponse = (n: number) => ({
	access_token: `access-${n}`,
	refresh_token: `refresh-${n}`,
	expires_in: 3600,
	scope: "offline read:profile",
	token_type: "bearer",
});

export const connect = (n = 1, expires_at = NOW + 3_600_000) =>
	env.WHOOP_KV.put(
		"whoop:tokens",
		JSON.stringify({ access_token: `access-${n}`, refresh_token: `refresh-${n}`, expires_at }),
	);
export const storedTokens = () =>
	env.WHOOP_KV.get<{ access_token: string; refresh_token: string; expires_at: number }>(
		"whoop:tokens",
		"json",
	);

export async function send(
	path: string,
	init?: RequestInit<IncomingRequestCfProperties>,
): Promise<Response> {
	const ctx = createExecutionContext();
	const request = new Request<unknown, IncomingRequestCfProperties>(ORIGIN + path, init);
	const response = await worker.fetch(request, env, ctx);
	await waitOnExecutionContext(ctx);
	return response;
}

export const rpc = (method: string, params: unknown, headers: Record<string, string> = AUTH) =>
	send("/mcp", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			...headers,
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
	});

/** Calls a tool through the full HTTP + auth + MCP stack and parses its JSON text. */
export async function callTool(name: string, args: Record<string, unknown> = {}) {
	const response = await rpc("tools/call", { name, arguments: args });
	const { result } = await response.json<{
		result: { isError?: boolean; content: { text: string }[] };
	}>();
	const text = result.content[0]?.text ?? "";
	let data: unknown = text;
	try {
		data = JSON.parse(text);
	} catch {}
	// biome-ignore lint/suspicious/noExplicitAny: assertions inspect arbitrary tool output
	return { isError: result.isError === true, data: data as any, text };
}
