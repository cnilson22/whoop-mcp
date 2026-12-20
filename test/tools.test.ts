import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fixtures from "./fixtures";
import { callTool, connect, mockWhoop } from "./helpers";

const { SLEEP_ID, WORKOUT_ID } = fixtures;

beforeEach(async () => {
	vi.spyOn(Date, "now").mockReturnValue(fixtures.NOW);
	await connect();
});
afterEach(() => vi.restoreAllMocks());

const collections = [
	["get_cycles", "/v2/cycle", fixtures.cycle()],
	["get_recovery", "/v2/recovery", fixtures.recovery()],
	["get_sleep", "/v2/activity/sleep", fixtures.sleep()],
	["get_workouts", "/v2/activity/workout", fixtures.workout()],
] as const;

describe("single-record tools", () => {
	it.each([
		["get_user_profile", {}, "/v2/user/profile/basic", fixtures.profile],
		["get_body_measurement", {}, "/v2/user/measurement/body", fixtures.body],
		["get_cycle_by_id", { cycle_id: 93845 }, "/v2/cycle/93845", fixtures.cycle()],
		["get_recovery", { cycle_id: 93845 }, "/v2/cycle/93845/recovery", fixtures.recovery()],
		["get_sleep", { cycle_id: 93845 }, "/v2/cycle/93845/sleep", fixtures.sleep()],
		["get_sleep_by_id", { sleep_id: SLEEP_ID }, `/v2/activity/sleep/${SLEEP_ID}`, fixtures.sleep()],
		[
			"get_workout_by_id",
			{ workout_id: WORKOUT_ID },
			`/v2/activity/workout/${WORKOUT_ID}`,
			fixtures.workout(),
		],
	])("%s %o reads %s", async (tool, args, path, record) => {
		const calls = mockWhoop({ [`GET ${path}`]: record });
		expect(await callTool(tool, args)).toMatchObject({ isError: false, data: record });
		expect(calls.map((call) => call.url)).toEqual([`https://api.prod.whoop.com/developer${path}`]);
		expect(calls[0]?.headers.get("Authorization")).toBe("Bearer access-1");
	});

	it("rejects ids that are not UUIDs before calling WHOOP", async () => {
		const calls = mockWhoop({});
		expect((await callTool("get_sleep_by_id", { sleep_id: "../../cycle" })).isError).toBe(true);
		expect((await callTool("get_workout_by_id", { workout_id: "1043" })).isError).toBe(true);
		expect(calls).toHaveLength(0);
	});
});

describe.each(collections)("%s", (tool, path, record) => {
	const route = `GET ${path}`;

	it("passes filters using WHOOP's parameter names and returns one page", async () => {
		const page = { records: [record], next_token: "MTIzOjEyMzEyMw" };
		const calls = mockWhoop({ [route]: page });
		const args = {
			start: "2026-12-01",
			end: "2026-12-10T00:00:00-08:00",
			limit: 5,
			next_token: "cursor==",
		};
		expect((await callTool(tool, args)).data).toEqual(page);
		expect(Object.fromEntries(new URL(calls[0]?.url ?? "").searchParams)).toEqual({
			start: "2026-12-01T00:00:00.000Z",
			end: "2026-12-10T08:00:00.000Z",
			limit: "5",
			nextToken: "cursor==",
		});
		expect(calls).toHaveLength(1);
	});

	it("follows next_token across pages with fetch_all", async () => {
		const pages: Record<string, unknown> = {
			first: { records: [record, record], next_token: "two" },
			two: { records: [record], next_token: "three" },
			three: { records: [record] },
		};
		const calls = mockWhoop({
			[route]: (request: Request) =>
				Response.json(pages[new URL(request.url).searchParams.get("nextToken") ?? "first"]),
		});
		const { data } = await callTool(tool, { fetch_all: true, start: "2026-12-01" });
		expect(data.records).toHaveLength(4);
		expect(data).toMatchObject({ truncated: false });
		expect(data.next_token).toBeUndefined();
		for (const call of calls) {
			expect(new URL(call.url).searchParams.get("start")).toBe("2026-12-01T00:00:00.000Z");
			expect(new URL(call.url).searchParams.get("limit")).toBe("25");
		}
		expect(calls).toHaveLength(3);
	});
});

describe("limits and errors", () => {
	it("stops fetch_all at 20 pages and returns a token to resume", async () => {
		const calls = mockWhoop({ "GET /v2/cycle": { records: [fixtures.cycle()], next_token: "x" } });
		const { data } = await callTool("get_cycles", { fetch_all: true });
		expect(calls).toHaveLength(20);
		expect(data).toMatchObject({ truncated: true, next_token: "x" });
	});

	it.each([
		["start after end", { start: "2026-12-10", end: "2026-12-01" }],
		["start equal to end", { start: "2026-12-10", end: "2026-12-10" }],
		["start in the future", { start: "2027-01-01" }],
		["not a date", { start: "last week" }],
		["an impossible date", { end: "2026-02-30" }],
		["a time without an offset", { start: "2026-12-01T10:00:00" }],
	])("rejects %s without calling WHOOP", async (_, args) => {
		const calls = mockWhoop({});
		const { isError, data } = await callTool("get_cycles", args);
		expect(isError).toBe(true);
		expect(data.error.code).toBe("invalid_input");
		expect(calls).toHaveLength(0);
	});

	it("reports 429 with the reset time WHOOP sends, and does not retry", async () => {
		const calls = mockWhoop({
			"GET /v2/cycle": () =>
				new Response(null, {
					status: 429,
					headers: { "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": "37" },
				}),
		});
		const { isError, data } = await callTool("get_cycles");
		expect(isError).toBe(true);
		expect(data.error).toEqual({
			code: "rate_limited",
			status: 429,
			retry_after_seconds: 37,
			message: expect.stringContaining("37 seconds"),
		});
		expect(calls).toHaveLength(1);
	});

	it.each([
		[400, "invalid_input"],
		[403, "forbidden"],
		[404, "not_found"],
		[500, "whoop_error"],
	])("maps HTTP %i to %s", async (status, code) => {
		mockWhoop({ "GET /v2/cycle/1": () => new Response("upstream detail", { status }) });
		const { isError, data } = await callTool("get_cycle_by_id", { cycle_id: 1 });
		expect(isError).toBe(true);
		expect(data.error).toMatchObject({ code, status });
	});

	it("reports network failures and malformed responses", async () => {
		mockWhoop({
			"GET /v2/cycle/1": () => Promise.reject(new TypeError("connection reset")),
			"GET /v2/cycle/2": () => new Response("<html>"),
			"GET /v2/cycle": {},
		});
		const code = async (tool: string, args = {}) => (await callTool(tool, args)).data.error.code;
		expect(await code("get_cycle_by_id", { cycle_id: 1 })).toBe("network_error");
		expect(await code("get_cycle_by_id", { cycle_id: 2 })).toBe("whoop_error");
		expect(await code("get_cycles")).toBe("whoop_error");
	});
});
