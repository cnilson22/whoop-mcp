import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { hasValidBearer } from "./auth";
import type { Env } from "./env";
import { handleCallback, handleStart } from "./oauth";
import { createServer } from "./tools";
import { WhoopClient } from "./whoop";

const methodNotAllowed = (allow: string) =>
	new Response("Method not allowed", { status: 405, headers: { Allow: allow } });

async function handleMcp(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	if (!(await hasValidBearer(request, env))) {
		return Response.json(
			{ error: "unauthorized", message: "Send Authorization: Bearer <MCP_AUTH_TOKEN>." },
			{ status: 401, headers: { "WWW-Authenticate": 'Bearer realm="whoop-mcp"' } },
		);
	}
	// Stateless: there are no sessions to resume or delete and no server-initiated messages to stream.
	if (request.method !== "POST") return methodNotAllowed("POST");

	const transport = new WebStandardStreamableHTTPServerTransport({
		sessionIdGenerator: undefined,
		enableJsonResponse: true,
	});
	await createServer(new WhoopClient(env, ctx)).connect(transport);
	return transport.handleRequest(request);
}

export default {
	async fetch(request, env, ctx) {
		const { pathname } = new URL(request.url);
		const isGet = request.method === "GET";
		switch (pathname) {
			case "/mcp":
				return handleMcp(request, env, ctx);
			case "/oauth/start":
				return isGet || request.method === "POST"
					? handleStart(request, env)
					: methodNotAllowed("GET, POST");
			case "/oauth/callback":
				return isGet ? handleCallback(request, env) : methodNotAllowed("GET");
			default:
				return new Response("Not found", { status: 404 });
		}
	},
} satisfies ExportedHandler<Env>;
