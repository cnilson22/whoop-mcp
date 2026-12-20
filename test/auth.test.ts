import { describe, expect, it } from "vitest";
import { verifyTokenConstantTime } from "../src/auth";
import type { Env } from "../src/env";
import { createWorkerHandler } from "../src/index";
import { FakeWhoop } from "./helpers/fake-whoop";
import { createEnv, ctx, MCP_TOKEN } from "./helpers/mock-kv";

const whoop = new FakeWhoop();
const worker = createWorkerHandler({ fetch: whoop.fetch });

describe.each(["/mcp", "/oauth/start"])("bearer auth on %s", (path) => {
  const send = (authorization?: string, env = createEnv().env) =>
    worker.fetch(
      new Request(`https://mcp.test${path}`, { headers: authorization === undefined ? {} : { Authorization: authorization } }),
      env,
      ctx
    );

  it.each([
    ["missing header", undefined, MCP_TOKEN],
    ["wrong scheme", `Basic ${MCP_TOKEN}`, MCP_TOKEN],
    ["bare token", MCP_TOKEN, MCP_TOKEN],
    ["empty token", "Bearer ", MCP_TOKEN],
    ["wrong token of equal length", `Bearer ${"x".repeat(MCP_TOKEN.length)}`, MCP_TOKEN],
    ["prefix of the token", `Bearer ${MCP_TOKEN.slice(0, -1)}`, MCP_TOKEN],
    ["token with a suffix", `Bearer ${MCP_TOKEN}x`, MCP_TOKEN],
    ["unset secret, no header", undefined, ""],
    ["unset secret, literal undefined", "Bearer undefined", undefined as unknown as string]
  ])("rejects %s with 401", async (_name, header, secret) => {
    const response = await send(header, { ...createEnv().env, MCP_AUTH_TOKEN: secret });
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe('Bearer realm="whoop-mcp"');
    expect(whoop.calls).toHaveLength(0);
  });

});

const listTools = (headers: Record<string, string> = {}, overrides: Partial<Env> = {}) =>
  worker.fetch(
    new Request("https://mcp.test/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${MCP_TOKEN}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...headers
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    }),
    createEnv(overrides).env,
    ctx
  );

it.each(["Bearer", "bearer"])("accepts the right token with the %s scheme", async (scheme) => {
  expect((await listTools({ Authorization: `${scheme} ${MCP_TOKEN}` })).status).toBe(200);
});

describe("Origin on /mcp", () => {
  const ALLOWED_ORIGINS = "https://one.example, https://two.example";

  it.each([
    "https://mcp.test",
    "http://localhost",
    "http://localhost:5173",
    "http://127.0.0.1",
    "http://127.0.0.1:8787",
    "https://one.example",
    "https://two.example"
  ])("allows %s", async (origin) => {
    expect((await listTools({ Origin: origin }, { ALLOWED_ORIGINS })).status).toBe(200);
  });

  it.each([
    "https://evil.example",
    "null",
    "",
    "http://mcp.test",
    "http://localhost.evil.example",
    "http://localhost:80@evil.example",
    "https://one.example.evil.example"
  ])("rejects '%s' with 403", async (origin) => {
    const response = await listTools({ Origin: origin }, { ALLOWED_ORIGINS });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "forbidden_origin" } });
  });

  it("rejects foreign origins when ALLOWED_ORIGINS is unset", async () => {
    expect((await listTools({ Origin: "https://one.example" })).status).toBe(403);
  });
});

it("never treats an empty expected token as a match", async () => {
  expect(await verifyTokenConstantTime("", "")).toBe(false);
  expect(await verifyTokenConstantTime("a", "a")).toBe(true);
});

it("serves health publicly and 404s unknown routes as JSON", async () => {
  const { env } = createEnv();
  const health = await worker.fetch(new Request("https://mcp.test/health"), env, ctx);
  expect([health.status, await health.json()]).toEqual([200, { status: "ok", service: "whoop-mcp" }]);
  const unknown = await worker.fetch(new Request("https://mcp.test/nope"), env, ctx);
  expect([unknown.status, await unknown.json()]).toMatchObject([404, { error: { code: "not_found" } }]);
});
