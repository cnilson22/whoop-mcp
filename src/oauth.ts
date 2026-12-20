import * as z from "zod/v4";
import { unauthorizedResponse, verifyBearerAuth, verifyTokenConstantTime } from "./auth";
import type { Env, FetchLike } from "./env";
import { jsonError } from "./responses";
import { WhoopApiError, WhoopNotAuthorizedError } from "./whoop/errors";
import { whoopFetch } from "./whoop/http";

const AUTHORIZE_URL = "https://api.prod.whoop.com/oauth/oauth2/auth";
const TOKEN_URL = "https://api.prod.whoop.com/oauth/oauth2/token";
const SCOPES =
  "offline read:profile read:body_measurement read:cycles read:recovery read:sleep read:workout";
const STATE_TTL_SECONDS = 600;
const MAX_FORM_BYTES = 4_096;
const NONCE_COOKIE = "whoop_oauth_nonce";
const TOKENS_KEY = "whoop:tokens";
const stateKey = (state: string) => `oauth:state:${state}`;

const storedTokensSchema = z.object({
  access_token: z.string(),
  refresh_token: z.string(),
  token_type: z.string(),
  scope: z.string(),
  /** Epoch milliseconds. */
  expires_at: z.number(),
  updated_at: z.string()
});
export type StoredTokens = z.infer<typeof storedTokensSchema>;

const oauthStateSchema = z.object({
  /** Stored because the code exchange must repeat it exactly. */
  redirect_uri: z.string(),
  /** Present when a browser started the flow: that same browser must finish it. */
  nonce_hash: z.string().optional()
});

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).nullish(),
  expires_in: z.number().positive(),
  token_type: z.string().nullish(),
  scope: z.string().nullish()
});

// --- Token store ---------------------------------------------------------------------------

export async function loadTokens(env: Env): Promise<StoredTokens | null> {
  const parsed = storedTokensSchema.safeParse(await env.WHOOP_KV.get(TOKENS_KEY, "json"));
  return parsed.success ? parsed.data : null;
}

async function saveTokens(env: Env, tokens: StoredTokens): Promise<void> {
  const value = JSON.stringify(tokens);
  try {
    await env.WHOOP_KV.put(TOKENS_KEY, value);
  } catch {
    // WHOOP has already invalidated the previous refresh token, so losing this write forces a
    // manual reconnect. KV allows one write per second per key, hence the pause.
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await env.WHOOP_KV.put(TOKENS_KEY, value);
  }
}

async function requestTokens(env: Env, fetchImpl: FetchLike, grant: Record<string, string>) {
  const result = await whoopFetch(fetchImpl, TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({
      ...grant,
      client_id: env.WHOOP_CLIENT_ID,
      client_secret: env.WHOOP_CLIENT_SECRET
    }).toString()
  });
  if (result.status >= 400 && result.status < 500) {
    throw new WhoopNotAuthorizedError(
      "WHOOP rejected the stored credentials (expired or revoked grant, or wrong WHOOP_CLIENT_ID / WHOOP_CLIENT_SECRET)."
    );
  }
  const parsed = tokenResponseSchema.safeParse(result.body);
  if (!result.ok || !parsed.success) {
    throw new WhoopApiError("whoop_token_error", "The WHOOP token endpoint failed. Retry shortly.", { status: 502 });
  }
  return parsed.data;
}

function toStoredTokens(
  response: z.infer<typeof tokenResponseSchema>,
  fallback: { refresh_token: string; scope: string }
): StoredTokens {
  return {
    access_token: response.access_token,
    refresh_token: response.refresh_token ?? fallback.refresh_token,
    token_type: response.token_type ?? "bearer",
    scope: response.scope ?? fallback.scope,
    expires_at: Date.now() + response.expires_in * 1000,
    updated_at: new Date().toISOString()
  };
}

/** Exchanges the refresh token and persists the result before returning it. */
export async function refreshWhoopTokens(env: Env, fetchImpl: FetchLike, current: StoredTokens): Promise<StoredTokens> {
  const response = await requestTokens(env, fetchImpl, {
    grant_type: "refresh_token",
    refresh_token: current.refresh_token,
    scope: "offline"
  });
  const tokens = toStoredTokens(response, current);
  await saveTokens(env, tokens);
  return tokens;
}

// --- Browser flow --------------------------------------------------------------------------

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

const randomToken = () => base64Url(crypto.getRandomValues(new Uint8Array(32)));

async function sha256(value: string): Promise<string> {
  return base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))));
}

function nonceCookie(request: Request, value: string, maxAge: number): string {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `${NONCE_COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/oauth/callback; Max-Age=${maxAge}${secure}`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** `body` is trusted HTML: escape anything dynamic before passing it in. */
function htmlPage(status: number, title: string, body: string, headers: Record<string, string> = {}): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:28rem;margin:15vh auto;padding:0 1rem}input,button{font:inherit;padding:.5rem;width:100%;box-sizing:border-box;margin-top:.5rem}</style></head><body><main><h1>${title}</h1>${body}</main></body></html>`,
    {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        // No form-action: Chrome applies it to the redirect after submit and would block WHOOP's login.
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
        ...headers
      }
    }
  );
}

function loginForm(error = ""): Response {
  return htmlPage(
    401,
    "Connect WHOOP",
    `${error && `<p role="alert">${error}</p>`}<form method="POST" action="/oauth/start"><label for="token">MCP Bearer token</label><input id="token" name="token" type="password" autocomplete="off" required><button type="submit">Continue to WHOOP</button></form>`,
    { "WWW-Authenticate": 'Bearer realm="whoop-mcp"' }
  );
}

/** Returns null once the body exceeds `maxBytes`, without buffering the rest. */
async function readLimitedText(request: Request, maxBytes: number): Promise<string | null> {
  if (Number(request.headers.get("Content-Length")) > maxBytes) return null;
  if (!request.body) return "";
  const decoder = new TextDecoder();
  const reader = (request.body as ReadableStream<Uint8Array>).getReader();
  let size = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

/** The submitted token, or null when the body is too large. */
async function formToken(request: Request): Promise<string | null> {
  if (!request.headers.get("Content-Type")?.toLowerCase().startsWith("application/x-www-form-urlencoded")) return "";
  const body = await readLimitedText(request, MAX_FORM_BYTES);
  return body === null ? null : (new URLSearchParams(body).get("token") ?? "").trim();
}

/** Requires the MCP token, otherwise any visitor could link their own WHOOP account to this server. */
export async function handleOAuthStart(request: Request, env: Env): Promise<Response> {
  const wantsHtml = request.headers.get("Accept")?.includes("text/html") ?? false;
  const viaBearer = await verifyBearerAuth(request, env.MCP_AUTH_TOKEN);
  let viaForm = false;
  if (!viaBearer && request.method === "POST") {
    const token = await formToken(request);
    if (token === null) return jsonError(413, "payload_too_large", `The form must not exceed ${MAX_FORM_BYTES} bytes.`);
    viaForm = await verifyTokenConstantTime(token, env.MCP_AUTH_TOKEN);
  }
  if (!viaBearer && !viaForm) {
    if (!wantsHtml) return unauthorizedResponse();
    return loginForm(request.method === "POST" ? "That token is not valid." : "");
  }

  if (!env.WHOOP_CLIENT_ID?.trim() || !env.WHOOP_CLIENT_SECRET?.trim()) {
    return jsonError(500, "server_misconfigured", "Set the WHOOP_CLIENT_ID and WHOOP_CLIENT_SECRET secrets first.");
  }

  const state = randomToken();
  const browserNonce = viaForm ? randomToken() : null;
  const redirectUri = env.WHOOP_REDIRECT_URI || `${new URL(request.url).origin}/oauth/callback`;
  const record: z.infer<typeof oauthStateSchema> = {
    redirect_uri: redirectUri,
    ...(browserNonce && { nonce_hash: await sha256(browserNonce) })
  };
  await env.WHOOP_KV.put(stateKey(state), JSON.stringify(record), { expirationTtl: STATE_TTL_SECONDS });

  const location = new URL(AUTHORIZE_URL);
  location.search = new URLSearchParams({
    response_type: "code",
    client_id: env.WHOOP_CLIENT_ID,
    redirect_uri: redirectUri,
    scope: SCOPES,
    state
  }).toString();
  return new Response(null, {
    status: 302,
    headers: {
      Location: location.toString(),
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      ...(browserNonce && { "Set-Cookie": nonceCookie(request, browserNonce, STATE_TTL_SECONDS) })
    }
  });
}

export async function handleOAuthCallback(request: Request, env: Env, fetchImpl: FetchLike): Promise<Response> {
  const response = await completeOAuth(request, env, fetchImpl);
  response.headers.append("Set-Cookie", nonceCookie(request, "", 0));
  return response;
}

async function completeOAuth(request: Request, env: Env, fetchImpl: FetchLike): Promise<Response> {
  const retry = '<p><a href="/oauth/start">Start again</a></p>';
  const params = new URL(request.url).searchParams;

  const error = params.get("error");
  if (error !== null) {
    const detail = [error, params.get("error_description")].filter(Boolean).join(": ").slice(0, 300);
    return htmlPage(400, "WHOOP authorization failed", `<p>${escapeHtml(detail)}</p>${retry}`);
  }

  const code = params.get("code");
  const state = params.get("state");
  // The format check also keeps oversized keys from reaching KV, which would throw.
  const stored = code && state && /^[\w-]{43}$/.test(state) ? await env.WHOOP_KV.get(stateKey(state), "json") : null;
  const record = oauthStateSchema.safeParse(stored).data;
  if (!code || !state || !record) {
    return htmlPage(400, "Invalid or expired request", `<p>This authorization link is not valid any more.</p>${retry}`);
  }
  await env.WHOOP_KV.delete(stateKey(state));

  if (record.nonce_hash !== undefined) {
    const nonce = /(?:^|;\s*)whoop_oauth_nonce=([\w-]+)/.exec(request.headers.get("Cookie") ?? "")?.[1] ?? "";
    if (!(await verifyTokenConstantTime(await sha256(nonce), record.nonce_hash))) {
      return htmlPage(400, "Wrong browser", `<p>Finish connecting in the same browser you started in.</p>${retry}`);
    }
  }

  try {
    const response = await requestTokens(env, fetchImpl, {
      grant_type: "authorization_code",
      code,
      redirect_uri: record.redirect_uri
    });
    if (!response.refresh_token) {
      return htmlPage(
        502,
        "WHOOP connection incomplete",
        `<p>WHOOP did not return a refresh token. Check that the app may request the "offline" scope.</p>${retry}`
      );
    }
    await saveTokens(env, toStoredTokens(response, { refresh_token: response.refresh_token, scope: SCOPES }));
  } catch (err) {
    if (!(err instanceof WhoopApiError)) throw err;
    return htmlPage(
      502,
      "WHOOP connection failed",
      `<p>The authorization code could not be exchanged (${escapeHtml(err.code)}). Check the WHOOP client ID, secret and redirect URI.</p>${retry}`
    );
  }
  return htmlPage(200, "WHOOP connected", "<p>Your WHOOP account is linked. You can close this page.</p>");
}
