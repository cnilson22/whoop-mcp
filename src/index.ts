import {
  createMcpHandler,
  isLegacyRequest,
  WebStandardStreamableHTTPServerTransport,
  type McpServer
} from "@modelcontextprotocol/server";
import { unauthorizedResponse, verifyBearerAuth } from "./auth";
import { defaultFetch, type Env, type WorkerDeps } from "./env";
import { createWhoopMcpServer } from "./mcp/server";
import { handleOAuthCallback, handleOAuthStart } from "./oauth";
import { jsonError } from "./responses";
import { WhoopClient } from "./whoop/client";
import { logError } from "./whoop/errors";

/** Blocks DNS rebinding and cross-site browser calls. Non-browser clients send no Origin. */
function isAllowedOrigin(request: Request, env: Env): boolean {
  const origin = request.headers.get("Origin");
  if (origin === null || origin === new URL(request.url).origin) return true;
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  return (env.ALLOWED_ORIGINS ?? "").split(",").some((entry) => entry.trim() === origin);
}

/** Serves 2025-era clients here because createMcpHandler's own fallback always answers them with SSE. */
async function handleLegacyMcp(request: Request, server: McpServer): Promise<Response> {
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true
  });
  server.server.onerror = (error) => logError("mcp_error", error);
  try {
    await server.connect(transport);
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}

async function route(request: Request, env: Env, ctx: ExecutionContext, deps: WorkerDeps): Promise<Response> {
  const { pathname } = new URL(request.url);
  const methodNotAllowed = (allow: string) =>
    jsonError(405, "method_not_allowed", `Use ${allow}.`, { Allow: allow });

  switch (pathname) {
    case "/health":
      if (request.method !== "GET") return methodNotAllowed("GET");
      return Response.json({ status: "ok", service: "whoop-mcp" });

    case "/oauth/start":
      if (request.method !== "GET" && request.method !== "POST") return methodNotAllowed("GET, POST");
      return handleOAuthStart(request, env);

    case "/oauth/callback":
      if (request.method !== "GET") return methodNotAllowed("GET");
      return handleOAuthCallback(request, env, deps.fetch ?? defaultFetch);

    case "/mcp": {
      if (!isAllowedOrigin(request, env)) return jsonError(403, "forbidden_origin", "This Origin is not allowed.");
      if (!(await verifyBearerAuth(request, env.MCP_AUTH_TOKEN))) return unauthorizedResponse();
      // Stateless server: there is no session to stream (GET) or end (DELETE).
      if (request.method !== "POST") return methodNotAllowed("POST");
      // One client per request: Workers forbids sharing in-flight I/O between requests.
      const client = new WhoopClient(env, {
        fetch: deps.fetch,
        signal: request.signal,
        waitUntil: (promise) => ctx.waitUntil(promise)
      });
      if (await isLegacyRequest(request)) return handleLegacyMcp(request, createWhoopMcpServer(client));
      return createMcpHandler(() => createWhoopMcpServer(client), {
        legacy: "reject",
        responseMode: "json",
        onerror: (error) => logError("mcp_error", error),
        // Empty sink: the SDK warns on every construction that json mode drops progress messages.
        logger: {}
      }).fetch(request);
    }

    default:
      return jsonError(404, "not_found", "Unknown route. The MCP endpoint is /mcp.");
  }
}

export function createWorkerHandler(deps: WorkerDeps = {}) {
  return {
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
      try {
        return await route(request, env, ctx, deps);
      } catch (error) {
        logError("unhandled_request_failure", error);
        return jsonError(500, "internal_error", "Unexpected server error.");
      }
    }
  };
}

export default createWorkerHandler() satisfies ExportedHandler<Env>;
