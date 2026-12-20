import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { createWorkerHandler } from "../src/index";
import { WhoopClient } from "../src/whoop/client";
import { WhoopApiError, WhoopNotAuthorizedError } from "../src/whoop/errors";
import { FakeWhoop } from "./helpers/fake-whoop";
import { createEnv, ctx, MCP_TOKEN, type MockKV } from "./helpers/mock-kv";

const ORIGIN = "https://mcp.test";
let whoop: FakeWhoop;
let env: Env;
let kv: MockKV;
let request: (path: string, init?: RequestInit) => Promise<Response>;

beforeEach(() => {
  whoop = new FakeWhoop();
  ({ env, kv } = createEnv());
  const worker = createWorkerHandler({ fetch: whoop.fetch });
  request = (path, init) => worker.fetch(new Request(ORIGIN + path, init), env, ctx);
});

const bearer = { headers: { Authorization: `Bearer ${MCP_TOKEN}` } };
const formPost = (token: string): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "text/html" },
  body: new URLSearchParams({ token }).toString()
});

async function startFlow(): Promise<string> {
  const response = await request("/oauth/start", bearer);
  return new URL(response.headers.get("Location")!).searchParams.get("state")!;
}

afterEach(() => vi.useRealTimers());

/** Starts from the browser form; returns the state and the cookie as the browser would send it back. */
async function startBrowserFlow() {
  const response = await request("/oauth/start", formPost(MCP_TOKEN));
  const setCookie = response.headers.get("Set-Cookie")!;
  const state = new URL(response.headers.get("Location")!).searchParams.get("state")!;
  return { state, setCookie, cookie: setCookie.split(";")[0]! };
}

describe("/oauth/start", () => {
  it.each([
    ["bearer header", bearer],
    ["form post", formPost(MCP_TOKEN)]
  ])("redirects to WHOOP and stores a short-lived state (%s)", async (_name, init) => {
    const response = await request("/oauth/start", init);
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("Location")!);
    expect(location.origin + location.pathname).toBe("https://api.prod.whoop.com/oauth/oauth2/auth");
    const params = Object.fromEntries(location.searchParams);
    expect(params).toMatchObject({
      response_type: "code",
      client_id: "client-id",
      redirect_uri: `${ORIGIN}/oauth/callback`,
      scope: "offline read:profile read:body_measurement read:cycles read:recovery read:sleep read:workout"
    });
    expect(params.state).toMatch(/^[\w-]{43}$/);
    expect(kv.ttls.get(`oauth:state:${params.state}`)).toBe(600);
    expect(location.toString()).not.toContain(MCP_TOKEN);
  });

  it("issues a new state every time", async () => {
    expect(await startFlow()).not.toBe(await startFlow());
  });

  it("gives browsers a POST form and other clients JSON, without creating state", async () => {
    const html = await request("/oauth/start", { headers: { Accept: "text/html" } });
    expect(html.status).toBe(401);
    expect(await html.text()).toContain('<form method="POST" action="/oauth/start">');
    const json = await request("/oauth/start");
    expect([json.status, await json.json()]).toMatchObject([401, { error: { code: "unauthorized" } }]);
    expect((await request("/oauth/start", formPost("wrong"))).status).toBe(401);
    expect((await request(`/oauth/start?token=${MCP_TOKEN}`)).status).toBe(401);
    expect(kv.store.size).toBe(0);
  });
});

describe("/oauth/start hardening", () => {
  it.each(["WHOOP_CLIENT_ID", "WHOOP_CLIENT_SECRET"] as const)("fails before storing state when %s is blank", async (name) => {
    for (const value of [" ", undefined as unknown as string]) {
      env[name] = value;
      const response = await request("/oauth/start", bearer);
      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({ error: { code: "server_misconfigured" } });
    }
    expect(kv.store.size).toBe(0);
  });

  it("rejects a body over 4 KiB, declared or streamed", async () => {
    const declared = formPost(MCP_TOKEN);
    declared.headers = { ...(declared.headers as Record<string, string>), "Content-Length": "4097" };
    expect((await request("/oauth/start", declared)).status).toBe(413);

    let pulled = 0;
    const endless = new ReadableStream({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(1024).fill(97));
      }
    });
    const streamed = { ...formPost(""), body: endless, duplex: "half" } as RequestInit;
    expect((await request("/oauth/start", streamed)).status).toBe(413);
    expect(pulled).toBeLessThan(10);
    expect(kv.store.size).toBe(0);
  });

  it("accepts a body of exactly 4 KiB", async () => {
    const body = `token=${MCP_TOKEN}&pad=`.padEnd(4096, "a");
    expect((await request("/oauth/start", { ...formPost(""), body })).status).toBe(302);
  });
});

describe("browser binding", () => {
  it("binds a form login to a cookie and stores only its hash", async () => {
    const { state, setCookie, cookie } = await startBrowserFlow();
    expect(setCookie).toMatch(
      /^whoop_oauth_nonce=[\w-]{43}; HttpOnly; SameSite=Lax; Path=\/oauth\/callback; Max-Age=600; Secure$/
    );
    const stored = kv.store.get(`oauth:state:${state}`)!;
    expect(JSON.parse(stored)).toHaveProperty("nonce_hash");
    expect(stored).not.toContain(cookie.split("=")[1]);

    const response = await request(`/oauth/callback?code=good-code&state=${state}`, { headers: { Cookie: `a=b; ${cookie}` } });
    expect(response.status).toBe(200);
    expect(response.headers.get("Set-Cookie")).toBe(
      "whoop_oauth_nonce=; HttpOnly; SameSite=Lax; Path=/oauth/callback; Max-Age=0; Secure"
    );
  });

  it.each([
    ["missing", undefined],
    ["wrong", `whoop_oauth_nonce=${"A".repeat(43)}`],
    ["misnamed", "xwhoop_oauth_nonce=x"]
  ])("rejects a %s cookie with 400", async (_name, cookie) => {
    const { state } = await startBrowserFlow();
    const response = await request(`/oauth/callback?code=good-code&state=${state}`, { headers: cookie ? { Cookie: cookie } : {} });
    expect(response.status).toBe(400);
    expect(response.headers.get("Set-Cookie")).toContain("Max-Age=0");
    expect(whoop.tokenCalls).toHaveLength(0);
    expect(kv.tokens()).toBeNull();
  });

  it("omits Secure on plain http, and sets no cookie for Bearer callers", async () => {
    const worker = createWorkerHandler({ fetch: whoop.fetch });
    const local = await worker.fetch(new Request("http://localhost:8787/oauth/start", formPost(MCP_TOKEN)), env, ctx);
    expect(local.headers.get("Set-Cookie")).toMatch(/Max-Age=600$/);
    expect((await request("/oauth/start", bearer)).headers.get("Set-Cookie")).toBeNull();
  });
});

describe("/oauth/callback", () => {
  it("rejects a state whose KV TTL has passed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const state = await startFlow();
    vi.setSystemTime(Date.now() + 601_000);
    expect((await request(`/oauth/callback?code=good-code&state=${state}`)).status).toBe(400);
    expect(whoop.tokenCalls).toHaveLength(0);
  });

  it.each([307, 308])("does not follow a %i from the token endpoint", async (status) => {
    whoop.override = () => new Response(null, { status, headers: { Location: "https://evil.example/" } });
    const response = await request(`/oauth/callback?code=good-code&state=${await startFlow()}`);
    expect(response.status).toBe(502);
    expect(await response.text()).toContain("whoop_unexpected_redirect");
    expect(whoop.calls.map((call) => call.redirect)).toEqual(["manual"]);
    expect(kv.tokens()).toBeNull();
  });

  it("exchanges the code, stores tokens and leaks nothing", async () => {
    const state = await startFlow();
    const response = await request(`/oauth/callback?code=good-code&state=${state}`);
    expect(response.status).toBe(200);
    const page = await response.text();
    for (const secret of ["access-1", "refresh-1", "client-secret"]) expect(page).not.toContain(secret);
    expect(Object.fromEntries(whoop.tokenCalls[0]!.form)).toEqual({
      grant_type: "authorization_code",
      code: "good-code",
      client_id: "client-id",
      client_secret: "client-secret",
      redirect_uri: `${ORIGIN}/oauth/callback`
    });
    expect(kv.tokens()).toMatchObject({ access_token: "access-1", refresh_token: "refresh-1", token_type: "bearer" });
    expect(kv.tokens()!.expires_at).toBeGreaterThan(Date.now() + 3_500_000);
  });

  it("uses WHOOP_REDIRECT_URI in both steps when set", async () => {
    env.WHOOP_REDIRECT_URI = "https://custom.test/oauth/callback";
    await request(`/oauth/callback?code=good-code&state=${await startFlow()}`);
    expect(whoop.tokenCalls[0]!.form.get("redirect_uri")).toBe("https://custom.test/oauth/callback");
  });

  it("rejects missing, unknown, oversized and replayed state", async () => {
    const state = await startFlow();
    const unknown = "A".repeat(43);
    for (const query of ["", "code=good-code", `state=${state}`, `code=good-code&state=${unknown}`, `code=x&state=${"a".repeat(600)}`]) {
      expect((await request(`/oauth/callback?${query}`)).status).toBe(400);
    }
    expect(whoop.tokenCalls).toHaveLength(0);
    expect((await request(`/oauth/callback?code=good-code&state=${state}`)).status).toBe(200);
    expect((await request(`/oauth/callback?code=good-code&state=${state}`)).status).toBe(400);
    expect(whoop.tokenCalls).toHaveLength(1);
  });

  it("shows WHOOP errors escaped", async () => {
    const response = await request("/oauth/callback?error=access_denied&error_description=%3Cscript%3Ealert(1)%3C/script%3E");
    expect(response.status).toBe(400);
    const page = await response.text();
    expect(page).toContain("access_denied");
    expect(page).not.toContain("<script>");
  });

  it("stores nothing when the exchange fails or lacks a refresh token", async () => {
    expect((await request(`/oauth/callback?code=bad-code&state=${await startFlow()}`)).status).toBe(502);
    whoop.omitRefreshToken = true;
    expect((await request(`/oauth/callback?code=good-code&state=${await startFlow()}`)).status).toBe(502);
    expect(kv.tokens()).toBeNull();
  });
});

it("never logs stored token text when the KV value is malformed", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  kv.store.set("whoop:tokens", "s3cr3t-token");
  const response = await request("/mcp", {
    method: "POST",
    headers: { ...bearer.headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_user_profile", arguments: {} } })
  });
  expect(await response.text()).not.toContain("s3cr3t");
  // Exact arguments: an Error object would hide its message from JSON.stringify.
  expect(log.mock.calls).toEqual([[{ event: "unexpected_tool_failure", error_name: "SyntaxError" }]]);
});

describe("token refresh", () => {
  const client = () => new WhoopClient(env, { fetch: whoop.fetch });

  it("refreshes before the call when the token is about to expire", async () => {
    kv.seedTokens({ expires_at: Date.now() + 30_000 });
    await client().getUserProfile();
    expect(Object.fromEntries(whoop.tokenCalls[0]!.form)).toEqual({
      grant_type: "refresh_token",
      refresh_token: "refresh-0",
      client_id: "client-id",
      client_secret: "client-secret",
      scope: "offline"
    });
    expect(whoop.apiCalls.map((call) => call.authorization)).toEqual(["Bearer access-1"]);
  });

  it("refreshes and retries once on 401, persisting the rotated refresh token", async () => {
    kv.seedTokens();
    whoop.accessToken = "something-newer";
    expect(await client().getUserProfile()).toMatchObject({ first_name: "John" });
    expect(whoop.apiCalls.map((call) => call.authorization)).toEqual(["Bearer access-0", "Bearer access-1"]);
    expect(kv.tokens()).toMatchObject({ access_token: "access-1", refresh_token: "refresh-1" });
  });

  it("keeps the old refresh token when WHOOP omits a new one", async () => {
    kv.seedTokens({ expires_at: 0 });
    whoop.omitRefreshToken = true;
    await client().getUserProfile();
    expect(kv.tokens()).toMatchObject({ access_token: "access-1", refresh_token: "refresh-0" });
  });

  it("gives up after one retry", async () => {
    kv.seedTokens();
    whoop.override = (call) => (call.method === "GET" ? new Response("", { status: 401 }) : undefined);
    await expect(client().getUserProfile()).rejects.toBeInstanceOf(WhoopNotAuthorizedError);
    expect(whoop.apiCalls).toHaveLength(2);
    expect(whoop.tokenCalls).toHaveLength(1);
  });

  it.each([
    ["proactive", { expires_at: 0 }],
    ["reactive", { access_token: "revoked" }]
  ])("shares one refresh between concurrent calls (%s)", async (_name, seed) => {
    kv.seedTokens(seed);
    const c = client();
    await Promise.all([c.getUserProfile(), c.getBodyMeasurement(), c.getCycles(), c.getSleep()]);
    expect(whoop.tokenCalls).toHaveLength(1);
  });

  it("adopts tokens refreshed by a parallel Worker request", async () => {
    kv.seedTokens({ expires_at: 0 });
    // Separate clients model separate requests; the loser's refresh token is already spent.
    await Promise.all([client().getUserProfile(), client().getUserProfile()]);
    expect(whoop.tokenCalls).toHaveLength(2);
    expect(kv.tokens()).toMatchObject({ access_token: "access-1", refresh_token: "refresh-1" });
  });

  it("retries a failed KV write so the rotated token is not lost", async () => {
    kv.seedTokens({ expires_at: 0 });
    kv.failNextPut = true;
    await client().getUserProfile();
    expect(kv.tokens()).toMatchObject({ refresh_token: "refresh-1" });
  });

  it("registers the refresh with waitUntil", async () => {
    kv.seedTokens({ expires_at: 0 });
    const waitUntil = vi.fn();
    await new WhoopClient(env, { fetch: whoop.fetch, waitUntil }).getUserProfile();
    expect(waitUntil).toHaveBeenCalledOnce();
  });

  it("reports a rejected refresh as needing reconnection and keeps stored tokens", async () => {
    kv.seedTokens({ expires_at: 0, refresh_token: "revoked" });
    const error = await client().getUserProfile().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WhoopNotAuthorizedError);
    expect((error as Error).message).toContain("/oauth/start");
    expect((error as Error).message).not.toContain("client-secret");
    expect(kv.tokens()).toMatchObject({ refresh_token: "revoked" });
  });

  it("treats a token endpoint outage as retryable, not as a lost connection", async () => {
    kv.seedTokens({ expires_at: 0 });
    whoop.override = (call) => (call.method === "POST" ? new Response("oops", { status: 503 }) : undefined);
    const error = await client().getUserProfile().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WhoopApiError);
    expect((error as WhoopApiError).code).toBe("whoop_token_error");
  });

  it("asks for connection when no tokens are stored", async () => {
    await expect(client().getUserProfile()).rejects.toBeInstanceOf(WhoopNotAuthorizedError);
    expect(whoop.calls).toHaveLength(0);
  });
});
