import { beforeEach, describe, expect, it, vi } from "vitest";
import { WhoopClient } from "../src/whoop/client";
import { WhoopNotFoundError, WhoopRateLimitError, WhoopValidationError } from "../src/whoop/errors";
import { bodyMeasurement, makeHistory, userProfile, uuid } from "./fixtures/whoop";
import { FakeWhoop } from "./helpers/fake-whoop";
import { createEnv, type MockKV } from "./helpers/mock-kv";

let whoop: FakeWhoop;
let client: WhoopClient;
let kv: MockKV;

beforeEach(() => {
  whoop = new FakeWhoop();
  Object.assign(whoop, makeHistory(60, Date.now()));
  const created = createEnv();
  kv = created.kv;
  kv.seedTokens();
  client = new WhoopClient(created.env, { fetch: whoop.fetch });
});

const lastPath = () => whoop.apiCalls.at(-1)!.url.pathname;
const queries = () => whoop.apiCalls.map((call) => Object.fromEntries(call.url.searchParams));

describe("endpoints", () => {
  it("reads every single-record endpoint", async () => {
    const cases: [() => Promise<unknown>, string, unknown][] = [
      [() => client.getUserProfile(), "/user/profile/basic", userProfile],
      [() => client.getBodyMeasurement(), "/user/measurement/body", bodyMeasurement],
      [() => client.getCycleById(999), "/cycle/999", whoop.cycles[1]],
      [() => client.getCycleRecovery(999), "/cycle/999/recovery", whoop.recoveries[1]],
      [() => client.getSleepById(uuid(1, 1)), `/activity/sleep/${uuid(1, 1)}`, whoop.sleeps[1]],
      [() => client.getWorkoutById(uuid(2, 1)), `/activity/workout/${uuid(2, 1)}`, whoop.workouts[1]]
    ];
    for (const [call, path, expected] of cases) {
      // Full equality also proves undeclared fields such as step_count pass through.
      expect(await call()).toEqual(expected);
      expect(lastPath()).toBe(`/developer/v2${path}`);
    }
    expect(whoop.apiCalls.every((call) => call.method === "GET")).toBe(true);
  });

  it("reads every collection endpoint", async () => {
    const cases = [
      [() => client.getCycles({ limit: 2 }), "/cycle", whoop.cycles],
      [() => client.getRecovery({ limit: 2 }), "/recovery", whoop.recoveries],
      [() => client.getSleep({ limit: 2 }), "/activity/sleep", whoop.sleeps],
      [() => client.getWorkouts({ limit: 2 }), "/activity/workout", whoop.workouts]
    ] as const;
    for (const [call, path, all] of cases) {
      expect(await call()).toEqual({
        records: all.slice(0, 2),
        count: 2,
        pages_fetched: 1,
        next_token: "page-2",
        truncated: false
      });
      expect(lastPath()).toBe(`/developer/v2${path}`);
    }
  });

  it("rejects malformed IDs without calling WHOOP", async () => {
    await expect(client.getSleepById("12345")).rejects.toBeInstanceOf(WhoopValidationError);
    await expect(client.getWorkoutById("../../user/profile/basic")).rejects.toBeInstanceOf(WhoopValidationError);
    for (const id of [0, 1.5, -1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, Number.MIN_SAFE_INTEGER - 1]) {
      await expect(client.getCycleById(id), String(id)).rejects.toBeInstanceOf(WhoopValidationError);
      await expect(client.getCycleRecovery(id), String(id)).rejects.toBeInstanceOf(WhoopValidationError);
    }
    expect(whoop.calls).toHaveLength(0);
  });
});

describe("tolerance", () => {
  it("accepts unknown score states and recoveries without a sleep", async () => {
    whoop.recoveries[0] = { ...whoop.recoveries[0]!, score_state: "SOMETHING_NEW", sleep_id: null };
    delete whoop.recoveries[1]!.sleep_id;
    whoop.cycles[0]!.score_state = "SOMETHING_NEW";
    expect((await client.getRecovery({ limit: 2 })).records).toEqual(whoop.recoveries.slice(0, 2));
    expect((await client.getCycles({ limit: 1 })).records[0]).toMatchObject({ score_state: "SOMETHING_NEW" });
  });

  it("reads tokens from KV once for concurrent cold-start calls", async () => {
    const get = vi.spyOn(kv, "get");
    await Promise.all([client.getCycles(), client.getRecovery(), client.getSleep(), client.getWorkouts()]);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("retries the KV load after a failed one", async () => {
    vi.spyOn(kv, "get").mockRejectedValueOnce(new Error("KV down"));
    await expect(client.getUserProfile()).rejects.toThrow("KV down");
    expect(await client.getUserProfile()).toEqual(userProfile);
  });
});

describe("pagination", () => {
  it("omits the question mark when there are no parameters", async () => {
    await client.getCycles();
    expect(whoop.apiCalls[0]!.url.href).toBe("https://api.prod.whoop.com/developer/v2/cycle");
  });

  it("sends next_token as nextToken and normalizes dates to UTC", async () => {
    await client.getCycles({ start: "2026-01-01T00:00:00-08:00", end: "2026-02-01", limit: 5, next_token: "page-5" });
    expect(queries()).toEqual([
      { limit: "5", start: "2026-01-01T08:00:00.000Z", end: "2026-02-01T00:00:00.000Z", nextToken: "page-5" }
    ]);
  });

  it("fetch_all follows every page with the same filters", async () => {
    const start = new Date(Date.now() - 100 * 86_400_000).toISOString();
    const result = await client.getWorkouts({ fetch_all: true, start });
    expect(result).toMatchObject({ count: 60, pages_fetched: 3, next_token: null, truncated: false });
    expect(result.records).toEqual(whoop.workouts);
    expect(queries()).toEqual([
      { limit: "25", start },
      { limit: "25", start, nextToken: "page-25" },
      { limit: "25", start, nextToken: "page-50" }
    ]);
  });

  it("stops at max_pages and says how to resume", async () => {
    const result = await client.getSleep({ fetch_all: true, max_pages: 2 });
    expect(result).toMatchObject({ count: 50, pages_fetched: 2, next_token: "page-50", truncated: true });
    await expect(client.getSleep({ fetch_all: true, max_pages: 21 })).rejects.toBeInstanceOf(WhoopValidationError);
  });

  it("stops when WHOOP repeats a next_token, keeping the records it has", async () => {
    const page = (records: unknown[], next_token: string) => Response.json({ records, next_token });
    const [first, second, third] = whoop.cycles;
    whoop.override = ({ url }) => {
      const token = url.searchParams.get("nextToken");
      if (token === "a") return page([second], "b");
      if (token === "b") return page([third], "a");
      return page([first], "a");
    };

    const looped = await client.getCycles({ fetch_all: true });
    expect(looped).toEqual({
      records: [first, second, third],
      count: 3,
      pages_fetched: 3,
      next_token: null,
      truncated: true
    });
    expect(whoop.apiCalls).toHaveLength(3);

    // The caller's own starting token counts as seen.
    const resumed = await client.getCycles({ fetch_all: true, next_token: "a" });
    expect(resumed).toMatchObject({ records: [second, third], next_token: null, truncated: true });
    expect(whoop.apiCalls).toHaveLength(5);
  });
});

describe("errors", () => {
  it.each([
    ["start equals end", { start: "2026-01-01", end: "2026-01-01" }],
    ["start after end", { start: "2026-01-02", end: "2026-01-01" }],
    ["start in the future without end", { start: "2999-01-01" }],
    ["impossible date", { start: "2026-02-30" }],
    ["timestamp without offset", { start: "2026-01-01T00:00:00" }],
    ["free text", { end: "yesterday" }],
    ["limit above 25", { limit: 26 }],
    ["limit of 0", { limit: 0 }]
  ])("rejects %s", async (_name, params) => {
    await expect(client.getCycles(params)).rejects.toBeInstanceOf(WhoopValidationError);
    expect(whoop.calls).toHaveLength(0);
  });

  it.each([
    ["Retry-After seconds", { "Retry-After": "30", "X-RateLimit-Reset": "3" }, 30],
    ["X-RateLimit-Reset", { "X-RateLimit-Reset": "3" }, 3],
    ["empty Retry-After, then X-RateLimit-Reset", { "Retry-After": "", "X-RateLimit-Reset": "3" }, 3],
    ["no usable value when both are blank", { "Retry-After": "", "X-RateLimit-Reset": " " }, undefined],
    ["no header", {}, undefined]
  ])("turns 429 into a rate limit error using %s", async (_name, headers: Record<string, string>, seconds) => {
    whoop.override = () => new Response("", { status: 429, headers });
    const error = await client.getCycles().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WhoopRateLimitError);
    expect((error as WhoopRateLimitError).code).toBe("whoop_rate_limited");
    expect((error as WhoopRateLimitError).toStructuredPayload().error.retry_after_seconds).toBe(seconds);
    expect(whoop.calls).toHaveLength(1);
  });

  it("does not follow redirects", async () => {
    whoop.override = () => new Response(null, { status: 307, headers: { Location: "https://evil.example/" } });
    await expect(client.getUserProfile()).rejects.toMatchObject({ code: "whoop_unexpected_redirect", status: 502 });
    expect(whoop.calls.map((call) => call.redirect)).toEqual(["manual"]);
  });

  it("maps other failures to structured codes", async () => {
    await expect(client.getCycleById(5)).rejects.toBeInstanceOf(WhoopNotFoundError);
    whoop.override = () => new Response("<html>", { status: 503 });
    await expect(client.getCycles()).rejects.toMatchObject({ code: "whoop_api_error", status: 503 });
    whoop.override = () => Response.json({ records: [{ id: "not-a-cycle" }] });
    await expect(client.getCycles()).rejects.toMatchObject({ code: "whoop_invalid_response" });
    whoop.override = () => Promise.reject(new TypeError("network down"));
    await expect(client.getCycles()).rejects.toMatchObject({ code: "whoop_unreachable" });
  });

  it("reports caller cancellation", async () => {
    const { env, kv } = createEnv();
    kv.seedTokens();
    const cancelled = new WhoopClient(env, {
      signal: AbortSignal.abort(),
      fetch: (_url, init) => Promise.reject(init!.signal!.reason as Error)
    });
    await expect(cancelled.getCycles()).rejects.toMatchObject({ code: "request_cancelled" });
  });
});
