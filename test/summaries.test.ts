import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WhoopClient } from "../src/whoop/client";
import { WhoopRateLimitError, WhoopValidationError } from "../src/whoop/errors";
import { buildDailyReadiness, buildWeeklyTrends } from "../src/whoop/summaries";
import { HOUR, makeHistory, makeSleep, makeWorkout, uuid } from "./fixtures/whoop";
import { FakeWhoop } from "./helpers/fake-whoop";
import { createEnv } from "./helpers/mock-kv";

// 12:00 in the fixtures' -08:00 timezone; the current cycle began at 22:00 the evening before.
const NOW = Date.parse("2026-12-19T20:00:00Z");
let whoop: FakeWhoop;
let client: WhoopClient;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  whoop = new FakeWhoop();
  Object.assign(whoop, makeHistory(100, NOW));
  const { env, kv } = createEnv();
  kv.seedTokens();
  client = new WhoopClient(env, { fetch: whoop.fetch });
});
afterEach(() => vi.useRealTimers());

describe("buildDailyReadiness", () => {
  it("summarizes the current cycle", async () => {
    expect(await buildDailyReadiness(client)).toEqual({
      cycle: {
        id: 1000,
        start: "2026-12-19T06:00:00.000Z",
        end: null,
        timezone_offset: "-08:00",
        day_strain: 10,
        kilojoule: 8000,
        avg_hr: 68,
        max_hr: 141
      },
      recovery: { score_state: "SCORED", score: 50, zone: "yellow", hrv_ms: 31.8, rhr_bpm: 64, spo2_pct: 95.7, skin_temp_c: 33.7 },
      sleep: {
        start: "2026-12-19T06:00:00.000Z",
        end: "2026-12-19T14:00:00.000Z",
        score_state: "SCORED",
        performance_pct: 98,
        efficiency_pct: 91.7,
        consistency_pct: 90,
        respiratory_rate: 16.1,
        asleep_min: 450,
        in_bed_min: 480,
        stages_min: { light: 240, deep: 90, rem: 120, awake: 30 },
        disturbances: 12,
        needed_min: 480,
        debt_min: 30
      },
      nap_only: false,
      naps: [],
      workouts: [
        { sport: "running", start: "2026-12-19T16:00:00.000Z", duration_min: 60, strain: 8.2, avg_hr: 123, max_hr: 146, distance_m: 1773 }
      ],
      notes: ["The cycle is in progress, so strain is still accumulating."]
    });
  });

  it("accepts the negative cycle IDs WHOOP returns", async () => {
    const id = -2132150721;
    whoop.cycles[0]!.id = id;
    whoop.recoveries[0]!.cycle_id = id;
    whoop.sleeps[0]!.cycle_id = id;
    const result = await buildDailyReadiness(client);
    expect(result).toMatchObject({ cycle: { id }, recovery: { score: 50 }, sleep: { asleep_min: 450 } });
    expect(whoop.apiCalls.map((call) => call.url.pathname)).toContain(`/developer/v2/cycle/${id}/recovery`);
  });

  it.each([
    [67, "green"],
    [66, "yellow"],
    [34, "yellow"],
    [33, "red"],
    [0, "red"]
  ])("puts a recovery of %i in the %s zone", async (score, zone) => {
    whoop.recoveries[0]!.score!.recovery_score = score;
    expect((await buildDailyReadiness(client)).recovery).toMatchObject({ score, zone });
  });

  it("handles an account with no data", async () => {
    Object.assign(whoop, { cycles: [], recoveries: [], sleeps: [], workouts: [] });
    expect(await buildDailyReadiness(client)).toMatchObject({ cycle: null, recovery: null, sleep: null, workouts: [] });
  });

  it("flags nap-only cycles instead of reusing an older night", async () => {
    whoop.recoveries.shift();
    whoop.sleeps[0] = makeSleep(500, NOW - 3 * HOUR, NOW - 2 * HOUR, { nap: true, cycle_id: 1000 });
    const result = await buildDailyReadiness(client);
    expect(result).toMatchObject({ nap_only: true, sleep: null, recovery: null, naps: [{ duration_min: 60 }] });
    expect(result.notes).toEqual(
      expect.arrayContaining([expect.stringContaining("Only naps"), expect.stringContaining("No recovery")])
    );
  });

  it("keeps naps apart from the primary sleep", async () => {
    whoop.sleeps.unshift(makeSleep(500, NOW - 2 * HOUR, NOW - HOUR, { nap: true, cycle_id: 1000 }));
    const result = await buildDailyReadiness(client);
    expect(result).toMatchObject({ nap_only: false, sleep: { end: "2026-12-19T14:00:00.000Z" } });
    expect(result.naps).toHaveLength(1);
  });

  it("reports unscored recovery, sleep and strain as null with notes", async () => {
    Object.assign(whoop.recoveries[0]!, { score_state: "PENDING_SCORE", score: undefined });
    Object.assign(whoop.sleeps[0]!, { score_state: "PENDING_SCORE", score: null });
    Object.assign(whoop.cycles[0]!, { score_state: "UNSCORABLE", score: undefined });
    const result = await buildDailyReadiness(client);
    expect(result).toMatchObject({
      cycle: { day_strain: null },
      recovery: { score_state: "PENDING_SCORE", score: null, zone: null },
      sleep: { score_state: "PENDING_SCORE", asleep_min: null, stages_min: null, needed_min: null }
    });
    expect(result.notes).toHaveLength(4);
  });

  it("says so when the latest cycle has already ended", async () => {
    whoop.cycles.shift();
    expect((await buildDailyReadiness(client)).notes[0]).toContain("may be out of date");
  });

  it("matches sleeps without cycle_id and accepts resp_rate", async () => {
    const sleep = whoop.sleeps[0]!;
    delete sleep.cycle_id;
    sleep.score!.respiratory_rate = undefined;
    sleep.score!.resp_rate = 15.04;
    whoop.recoveries.shift();
    expect((await buildDailyReadiness(client)).sleep).toMatchObject({ asleep_min: 450, respiratory_rate: 15 });
  });

  it("lists a nap linked from the recovery only as a nap", async () => {
    whoop.sleeps[0]!.nap = true;
    const result = await buildDailyReadiness(client);
    expect(result).toMatchObject({ sleep: null, nap_only: true, naps: [{ duration_min: 480 }] });
    expect(whoop.calls.some((call) => call.url.pathname.includes("/activity/sleep/"))).toBe(false);
  });

  it.each([
    ["uses", false],
    ["ignores a nap as", true]
  ])("%s the linked sleep fetched by ID when the list lacks it", async (_name, nap) => {
    whoop.sleeps[0]!.nap = nap;
    const linked = whoop.sleeps[0]!;
    whoop.override = (call) =>
      call.url.pathname.endsWith("/activity/sleep") ? Response.json({ records: [] }) : undefined;
    const result = await buildDailyReadiness(client);
    expect(whoop.calls.at(-1)!.url.pathname).toBe(`/developer/v2/activity/sleep/${linked.id}`);
    if (nap) expect(result.sleep).toBeNull();
    else expect(result.sleep).toMatchObject({ end: linked.end, asleep_min: 450 });
  });

  it("handles a recovery without a sleep ID", async () => {
    whoop.recoveries[0]!.sleep_id = null;
    expect((await buildDailyReadiness(client)).sleep).toMatchObject({ asleep_min: 450 });
    whoop.sleeps.shift();
    expect((await buildDailyReadiness(client)).sleep).toBeNull();
  });

  it("reports missing sleep stages as null, and sums the ones present", async () => {
    const stages = whoop.sleeps[0]!.score!.stage_summary!;
    stages.total_light_sleep_time_milli = null;
    delete stages.total_slow_wave_sleep_time_milli;
    expect((await buildDailyReadiness(client)).sleep).toMatchObject({ asleep_min: 120 });
    stages.total_rem_sleep_time_milli = null;
    expect((await buildDailyReadiness(client)).sleep).toMatchObject({ asleep_min: null });
  });

  it("tolerates a cycle that starts slightly in the future", async () => {
    whoop.cycles[0]!.start = new Date(NOW + 2_000).toISOString();
    expect((await buildDailyReadiness(client)).cycle).toMatchObject({ id: 1000 });
  });

  it("propagates rate limits rather than returning partial data", async () => {
    whoop.override = (call) =>
      call.url.pathname.endsWith("/recovery") ? new Response("", { status: 429, headers: { "Retry-After": "12" } }) : undefined;
    await expect(buildDailyReadiness(client)).rejects.toMatchObject({ code: "whoop_rate_limited", retryAfterSeconds: 12 });
  });
});

describe("buildWeeklyTrends", () => {
  it("aggregates exactly the requested days", async () => {
    const result = await buildWeeklyTrends(client);
    expect(result.daily.map((day) => day.date)).toEqual(
      ["13", "14", "15", "16", "17", "18", "19"].map((day) => `2026-12-${day}`)
    );
    expect(result.daily.at(-1)).toEqual({
      date: "2026-12-19",
      recovery: 50,
      hrv_ms: 31.8,
      rhr_bpm: 64,
      sleep_hours: 7.5,
      sleep_efficiency_pct: 91.7,
      sleep_performance_pct: 98,
      strain: 10,
      workout_count: 1,
      in_progress: true
    });
    expect(result).toMatchObject({
      recovery: { avg: 53, min: 50, max: 56, count: 7 },
      sleep_hours: { avg: 7.5, min: 7.5, max: 7.5, count: 7 },
      // Days 1-6 have strain 11,12,13,14,10,11; today's partial 10 is excluded.
      strain: { avg: 11.8, min: 10, max: 14, count: 6 },
      workouts: {
        total_count: 7,
        total_duration_min: 420,
        total_strain: 57.7,
        avg_strain: 8.2,
        by_sport: { running: { count: 7, duration_min: 420, strain: 57.7 } }
      },
      data_completeness: { days_requested: 7, cycles: 7, scored_recoveries: 7, truncated: false }
    });
  });

  it("aggregates 90 days over several pages within the subrequest budget", async () => {
    const result = await buildWeeklyTrends(client, { days: 90 });
    expect(result.daily).toHaveLength(90);
    expect(result.recovery).toEqual({ avg: 54.5, min: 50, max: 59, count: 90 });
    expect(result.workouts.total_count).toBe(90);
    expect(result.data_completeness.truncated).toBe(false);
    expect(whoop.calls.length).toBeLessThanOrEqual(32);
  });

  it("reports truncation when a collection exceeds the page cap", async () => {
    whoop.workouts = Array.from({ length: 300 }, (_, i) => makeWorkout(i, NOW - (i + 2) * HOUR, NOW - (i + 1) * HOUR));
    const result = await buildWeeklyTrends(client, { days: 30 });
    expect(whoop.calls.filter((call) => call.url.pathname.endsWith("/workout"))).toHaveLength(8);
    expect(result.data_completeness.truncated).toBe(true);
    expect(result.notes).toEqual(expect.arrayContaining([expect.stringContaining("page limit")]));
  });

  it("ends at end_date, inclusive for plain dates", async () => {
    const result = await buildWeeklyTrends(client, { days: 2, end_date: "2026-12-10" });
    expect(result.window).toEqual({ start: "2026-12-09T00:00:00.000Z", end: "2026-12-11T00:00:00.000Z", days: 2 });
    expect(result.daily.map((day) => day.date)).toEqual(["2026-12-09", "2026-12-10"]);
  });

  it.each([
    ["-08:00", -8],
    ["+00:00", 0],
    ["+02:00", 2]
  ])("assigns cycles and workouts to local days at %s", async (timezone_offset, hours) => {
    // Bedtime is 22:00 local, so the newest cycle began at 22:00 on the 18th.
    const bedtime = Date.parse("2026-12-18T22:00:00Z") - hours * HOUR;
    vi.setSystemTime(bedtime + 14 * HOUR);
    const history = makeHistory(20, bedtime + 14 * HOUR);
    history.cycles.forEach((cycle, i) => {
      cycle.timezone_offset = timezone_offset;
      // A 21:00 workout falls on the next UTC day west of Greenwich.
      const start = Date.parse(cycle.start) + 23 * HOUR;
      if (cycle.end) history.workouts.push(makeWorkout(100 + i, start, start + HOUR / 2));
    });
    Object.assign(whoop, history);

    const past = await buildWeeklyTrends(client, { days: 2, end_date: "2026-12-10" });
    expect(past.daily.map((day) => [day.date, day.workout_count])).toEqual([["2026-12-09", 2], ["2026-12-10", 2]]);
    expect(past.workouts.total_count).toBe(4);

    const latest = await buildWeeklyTrends(client, { days: 3 });
    expect(latest.daily.map((day) => [day.date, day.workout_count])).toEqual([
      ["2026-12-17", 2],
      ["2026-12-18", 2],
      ["2026-12-19", 1]
    ]);
    expect(latest.workouts.total_count).toBe(5);
  });

  it("keeps Monday's label on Monday even when bedtime is after midnight", async () => {
    // Cycle 1: woke Monday 2026-12-14 at 07:00 UTC, went to bed Tuesday 00:30 UTC (after midnight).
    // Cycle 2: woke Tuesday 2026-12-15 at 08:00 UTC, went to bed Tuesday 23:00 UTC.
    const history = makeHistory(3, Date.parse("2026-12-16T12:00:00Z"));
    history.cycles[0] = {
      ...history.cycles[0]!,
      id: 201,
      start: "2026-12-13T23:00:00.000Z",
      end: "2026-12-15T00:30:00.000Z",
      timezone_offset: "+00:00"
    };
    history.sleeps[0] = {
      ...history.sleeps[0]!,
      cycle_id: 201,
      start: "2026-12-13T23:00:00.000Z",
      end: "2026-12-14T07:00:00.000Z",
      timezone_offset: "+00:00"
    };
    history.recoveries[0] = { ...history.recoveries[0]!, cycle_id: 201, sleep_id: history.sleeps[0].id };

    history.cycles[1] = {
      ...history.cycles[1]!,
      id: 202,
      start: "2026-12-15T00:30:00.000Z",
      end: "2026-12-15T23:00:00.000Z",
      timezone_offset: "+00:00"
    };
    history.sleeps[1] = {
      ...history.sleeps[1]!,
      cycle_id: 202,
      start: "2026-12-15T00:30:00.000Z",
      end: "2026-12-15T08:00:00.000Z",
      timezone_offset: "+00:00"
    };
    history.recoveries[1] = { ...history.recoveries[1]!, cycle_id: 202, sleep_id: history.sleeps[1].id };

    Object.assign(whoop, {
      cycles: history.cycles.slice(0, 2),
      sleeps: history.sleeps.slice(0, 2),
      recoveries: history.recoveries.slice(0, 2),
      workouts: []
    });

    const result = await buildWeeklyTrends(client, { days: 2, end_date: "2026-12-15" });
    expect(result.daily.map((day) => day.date)).toEqual(["2026-12-14", "2026-12-15"]);
  });

  it("counts sports named like Object.prototype members", async () => {
    ["constructor", "toString", "__proto__"].forEach((name, i) => (whoop.workouts[i]!.sport_name = name));
    const { by_sport } = (await buildWeeklyTrends(client)).workouts;
    expect(Object.keys(by_sport).sort()).toEqual(["__proto__", "constructor", "running", "toString"]);
    expect(Object.entries(by_sport)).toContainEqual(["constructor", { count: 1, duration_min: 60, strain: 8.2 }]);
  });

  it("leaves sleeps without stage data and linked naps out of sleep statistics", async () => {
    const stages = whoop.sleeps[1]!.score!.stage_summary!;
    stages.total_light_sleep_time_milli = null;
    stages.total_slow_wave_sleep_time_milli = null;
    stages.total_rem_sleep_time_milli = null;
    whoop.sleeps[2]!.nap = true;
    const result = await buildWeeklyTrends(client);
    expect(result.sleep_hours).toEqual({ avg: 7.5, min: 7.5, max: 7.5, count: 5 });
    expect(result.daily.slice(-3).map((day) => day.sleep_hours)).toEqual([null, null, 7.5]);
  });

  it("matches sleeps by cycle, or by time when they lack a cycle ID", async () => {
    whoop.recoveries = [];
    delete whoop.sleeps[1]!.cycle_id;
    whoop.sleeps[1]!.id = uuid(3, 1);
    expect((await buildWeeklyTrends(client)).sleep_hours.count).toBe(7);
  });

  it("returns null statistics for empty data", async () => {
    Object.assign(whoop, { cycles: [], recoveries: [], sleeps: [], workouts: [] });
    const result = await buildWeeklyTrends(client);
    const empty = { avg: null, min: null, max: null, count: 0 };
    expect(result).toMatchObject({ recovery: empty, sleep_hours: empty, strain: empty, daily: [] });
    expect(result.workouts).toEqual({ total_count: 0, total_duration_min: 0, total_strain: 0, avg_strain: null, by_sport: {} });
    expect(JSON.stringify(result)).not.toMatch(/NaN|Infinity/);
  });

  it("excludes naps, missing recoveries and unscored records from statistics", async () => {
    whoop.recoveries.splice(1, 1);
    Object.assign(whoop.recoveries[1]!, { score_state: "UNSCORABLE", score: undefined });
    whoop.sleeps[3] = { ...whoop.sleeps[3]!, nap: true, id: "ecfc6a15-4661-442f-a9a4-ffffffffffff" };
    Object.assign(whoop.workouts[0]!, { score_state: "PENDING_SCORE", score: undefined });
    const result = await buildWeeklyTrends(client);
    expect(result.recovery.count).toBe(5);
    expect(result.sleep_hours.count).toBe(6);
    expect(result.daily.at(-4)).toMatchObject({ date: "2026-12-16", sleep_hours: null });
    expect(result.workouts).toMatchObject({ total_count: 7, total_strain: 49.5 });
  });

  it.each([
    { days: 0 },
    { days: 91 },
    { days: 1.5 },
    { end_date: "last week" },
    { end_date: "2026-12-21" },
    { end_date: new Date(NOW + HOUR).toISOString() }
  ])("rejects %o", async (options) => {
    await expect(buildWeeklyTrends(client, options)).rejects.toBeInstanceOf(WhoopValidationError);
    expect(whoop.calls).toHaveLength(0);
  });

  it("propagates rate limits", async () => {
    whoop.override = () => new Response("", { status: 429 });
    await expect(buildWeeklyTrends(client)).rejects.toBeInstanceOf(WhoopRateLimitError);
  });
});
