import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Cycle, Recovery, Sleep, Workout } from "../src/whoop";
import { cycle, DAY, HOUR, NOW, nap, recovery, sleep, workout } from "./fixtures";
import { callTool, connect, mockWhoop } from "./helpers";

beforeEach(async () => {
	vi.spyOn(Date, "now").mockReturnValue(NOW);
	await connect();
});
afterEach(() => vi.restoreAllMocks());

interface Data {
	cycles?: Cycle[];
	recoveries?: Recovery[];
	sleeps?: Sleep[];
	workouts?: Workout[];
}
const mockData = ({ cycles = [], recoveries = [], sleeps = [], workouts = [] }: Data) =>
	mockWhoop({
		"GET /v2/cycle": { records: cycles },
		"GET /v2/recovery": { records: recoveries },
		"GET /v2/activity/sleep": { records: sleeps },
		"GET /v2/activity/workout": { records: workouts },
	});
const rateLimitOn = (path: string) =>
	mockWhoop({
		"GET /v2/cycle": { records: [cycle()] },
		"GET /v2/recovery": { records: [recovery()] },
		"GET /v2/activity/sleep": { records: [sleep()] },
		"GET /v2/activity/workout": { records: [] },
		[path]: () => new Response(null, { status: 429, headers: { "X-RateLimit-Reset": "12" } }),
	});

describe("get_daily_readiness", () => {
	it("returns a compact snapshot of the current cycle", async () => {
		mockData({
			cycles: [cycle()],
			recoveries: [recovery(), recovery(1)],
			sleeps: [nap(), sleep(), sleep(1)],
			workouts: [workout()],
		});
		const { data, text } = await callTool("get_daily_readiness");
		expect(data).toEqual({
			date: "2026-12-19",
			cycle: { id: 93845, start: "2026-12-19T06:00:00.000Z", end: null },
			recovery: {
				score_pct: 44,
				zone: "yellow",
				hrv_ms: 31.8,
				rhr_bpm: 64,
				spo2_pct: 95.7,
				skin_temp_c: 33.7,
			},
			sleep: {
				start: "2026-12-19T06:00:00.000Z",
				end: "2026-12-19T14:24:32.735Z",
				performance_pct: 98,
				efficiency_pct: 91.7,
				consistency_pct: 90,
				respiratory_rate: 16.1,
				asleep_min: 457,
				in_bed_min: 505,
				stages_min: { light: 248, deep: 111, rem: 98, awake: 23 },
				disturbances: 12,
				need_min: { total: 466, from_debt: 6, from_strain: 3, from_naps: 0 },
			},
			naps_min: 30,
			strain: { day: 5.3, kilojoules: 8288, avg_hr: 68, max_hr: 141 },
			workouts_last_48h: [
				{
					sport: "weightlifting",
					start: "2026-12-19T17:00:00.000Z",
					duration_min: 60,
					strain: 8.2,
					avg_hr: 123,
					max_hr: 146,
				},
			],
			notes: ["The cycle is in progress, so day strain can still rise."],
		});
		expect(text.length).toBeLessThan(1200);
	});

	it("never passes off yesterday's recovery or sleep as today's", async () => {
		mockData({ cycles: [cycle()], recoveries: [recovery(1)], sleeps: [sleep(1)] });
		const { data } = await callTool("get_daily_readiness");
		expect(data).toMatchObject({ recovery: null, sleep: null, workouts_last_48h: [] });
		expect(data.notes).toContain("No recovery for the current cycle yet.");
		expect(data.notes).toContain("No sleep was recorded for the current cycle.");
	});

	it("does not treat a nap as the night's sleep", async () => {
		mockData({ cycles: [cycle()], recoveries: [recovery()], sleeps: [nap()] });
		const { data } = await callTool("get_daily_readiness");
		expect(data).toMatchObject({ sleep: null, naps_min: 30 });
		expect(data.notes.join()).toContain("Only naps");
	});

	it("explains records WHOOP has not scored", async () => {
		const pending = { score_state: "PENDING_SCORE", score: undefined } as const;
		mockData({
			cycles: [cycle(0, pending)],
			recoveries: [recovery(0, { score_state: "UNSCORABLE", score: undefined })],
			sleeps: [sleep(0, pending)],
			workouts: [workout(0, pending)],
		});
		const { isError, data } = await callTool("get_daily_readiness");
		expect(isError).toBe(false);
		expect(data).toMatchObject({ recovery: null, sleep: null, strain: null });
		expect(data.workouts_last_48h[0].strain).toBeNull();
		expect(data.notes.join()).toMatch(/UNSCORABLE.*PENDING_SCORE.*PENDING_SCORE/);
	});

	it("handles an account with no data", async () => {
		mockData({});
		expect((await callTool("get_daily_readiness")).data.date).toBeNull();
	});

	it("reports a rate limit instead of a partial snapshot", async () => {
		rateLimitOn("GET /v2/recovery");
		const { isError, data } = await callTool("get_daily_readiness");
		expect(isError).toBe(true);
		expect(data.error).toMatchObject({ code: "rate_limited", retry_after_seconds: 12 });
	});
});

describe("get_weekly_trends", () => {
	const week = [0, 1, 2, 3, 4, 5, 6, 7, 8];

	it("aggregates seven days by default", async () => {
		const calls = mockData({
			cycles: week.map((n) => cycle(n)),
			recoveries: week.map((n) => recovery(n)),
			sleeps: week.flatMap((n) => [nap(n), sleep(n)]),
			workouts: [workout(0), workout(2), workout(2, { sport_name: "running" }), workout(8)],
		});
		const { data } = await callTool("get_weekly_trends");
		expect(data).toMatchObject({
			days_requested: 7,
			days_with_data: 7,
			recovery_pct: { avg: 74, min: 44, max: 104, days: 7 },
			hrv_ms: { avg: 34.8, min: 31.8, max: 37.8, days: 7 },
			rhr_bpm: { avg: 61, min: 58, max: 64, days: 7 },
			sleep_hours: { avg: 7.6, min: 7.6, max: 7.6, days: 7 },
			sleep_efficiency_pct: { avg: 91.7 },
			sleep_performance_pct: { avg: 98 },
			// Days 1-6 only: today's strain is still building.
			day_strain: { avg: 8.8, min: 6.3, max: 11.3, days: 6 },
			workouts: {
				count: 3,
				total_min: 180,
				kilojoules: 4708,
				by_sport: { weightlifting: 2, running: 1 },
			},
		});
		const { columns, rows } = data.daily;
		expect(rows).toHaveLength(7);
		expect(rows[0][0]).toBe("2026-12-13");
		expect(rows.every((row: unknown[]) => row.length === columns.length)).toBe(true);
		expect(rows[6]).toEqual(["2026-12-19", 44, 31.8, 64, 7.6, 91.7, 98, 5.3, 1, 60]);
		expect(new URL(calls[0]?.url ?? "").searchParams.get("start")).toBe(
			new Date(NOW - 8 * DAY).toISOString(),
		);
	});

	it("leaves gaps out of the averages instead of counting them as zero", async () => {
		mockData({
			cycles: [cycle(0), cycle(1), cycle(2)],
			recoveries: [recovery(0), recovery(2, { score_state: "UNSCORABLE", score: undefined })],
			sleeps: [sleep(0), nap(1)],
		});
		const { data } = await callTool("get_weekly_trends");
		expect(data.recovery_pct).toEqual({ avg: 44, min: 44, max: 44, days: 1 });
		expect(data.sleep_hours.days).toBe(1);
		expect(data.daily.rows[1].slice(1, 7)).toEqual([null, null, null, null, null, null]);
	});

	it("reads 90 days across pages within the Workers Free request budget", async () => {
		const serve = (records: unknown[]) => (request: Request) => {
			const offset = Number(new URL(request.url).searchParams.get("nextToken") ?? 0);
			const next = offset + 25;
			return Response.json({
				records: records.slice(offset, next),
				next_token: next < records.length ? String(next) : null,
			});
		};
		const days = Array.from({ length: 91 }, (_, n) => n);
		const calls = mockWhoop({
			"GET /v2/cycle": serve(days.map((n) => cycle(n))),
			"GET /v2/recovery": serve(days.map((n) => recovery(n))),
			"GET /v2/activity/sleep": serve(days.flatMap((n) => [nap(n), sleep(n)])),
			"GET /v2/activity/workout": serve(days.map((n) => workout(n))),
		});
		const { data, text } = await callTool("get_weekly_trends", { days: 90 });
		expect(data.days_with_data).toBe(90);
		expect(data.sleep_hours.days).toBe(90);
		expect(data.notes.join()).not.toContain("more records");
		expect(calls.length).toBeLessThan(48);
		expect(text.length).toBeLessThan(8000);
	});

	it("says so when the data is cut off", async () => {
		mockWhoop({
			"GET /v2/cycle": { records: [cycle()] },
			"GET /v2/recovery": { records: [] },
			"GET /v2/activity/sleep": { records: [nap()], next_token: "more" },
			"GET /v2/activity/workout": { records: [] },
		});
		expect((await callTool("get_weekly_trends")).data.notes.join()).toContain("more records");
	});

	it("dates a cycle by the day the wearer wakes up", async () => {
		const at = (start: string, timezone_offset: string) => cycle(0, { start, timezone_offset });
		mockData({
			cycles: [
				at("2026-12-18T15:30:00.000Z", "+09:00"), // 00:30 on the 19th in Tokyo
				at("2026-12-18T04:00:00.000Z", "-05:00"), // 23:00 on the 17th in New York
				at("2026-12-16T23:00:00.000Z", "Z"),
				at("2026-12-15T21:00:00.000Z", "-08:00"), // strap put on at 13:00, no sleep
				cycle(5, { start: "2026-12-14T21:00:00.000Z" }), // night shift: asleep 13:00-20:00
			],
			sleeps: [sleep(5, { start: "2026-12-14T21:00:00.000Z", end: "2026-12-15T04:00:00.000Z" })],
		});
		const { data } = await callTool("get_weekly_trends");
		expect(data.daily.rows.map((row: unknown[]) => row[0])).toEqual([
			"2026-12-14",
			"2026-12-15",
			"2026-12-17",
			"2026-12-18",
			"2026-12-19",
		]);
	});

	it("returns nulls, not NaN, when there is no data", async () => {
		mockData({});
		const { isError, data } = await callTool("get_weekly_trends", { days: 1 });
		expect(isError).toBe(false);
		expect(data).toMatchObject({ days_with_data: 0, recovery_pct: null, workouts: { count: 0 } });
	});

	it.each([0, 91, 7.5])("rejects days=%d", async (days) => {
		const calls = mockData({});
		expect((await callTool("get_weekly_trends", { days })).isError).toBe(true);
		expect(calls).toHaveLength(0);
	});

	it("reports a rate limit", async () => {
		rateLimitOn("GET /v2/activity/workout");
		expect((await callTool("get_weekly_trends")).data.error.code).toBe("rate_limited");
	});

	it("uses the longest sleep when a night is split", async () => {
		const short = sleep(0, { end: new Date(Date.parse(sleep().start) + HOUR).toISOString() });
		if (short.score) {
			short.score.stage_summary = {
				...short.score.stage_summary,
				total_light_sleep_time_milli: 0,
				total_rem_sleep_time_milli: 0,
			};
		}
		mockData({ cycles: [cycle()], sleeps: [short, sleep()] });
		expect((await callTool("get_weekly_trends")).data.sleep_hours.avg).toBe(7.6);
	});
});
