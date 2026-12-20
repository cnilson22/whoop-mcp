import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cycle, NOW, profile, recovery, sleep, workout } from "./fixtures";
import {
	AUTH,
	callTool,
	connect,
	mockWhoop,
	ORIGIN,
	send,
	storedTokens,
	TOKEN_ROUTE,
	tokenResponse,
} from "./helpers";

beforeEach(async () => {
	vi.spyOn(Date, "now").mockReturnValue(NOW);
	await env.WHOOP_KV.delete("whoop:tokens");
});
afterEach(() => vi.restoreAllMocks());

const start = () => send("/oauth/start", { headers: AUTH, redirect: "manual" });
const stateOf = (response: Response) =>
	new URL(response.headers.get("Location") ?? "").searchParams.get("state") ?? "";

describe("/oauth/start", () => {
	it("redirects to WHOOP with every read scope, offline, and a state stored with a TTL", async () => {
		const put = vi.spyOn(env.WHOOP_KV, "put");
		const response = await start();
		expect(response.status).toBe(302);
		const url = new URL(response.headers.get("Location") ?? "");
		expect(url.origin + url.pathname).toBe("https://api.prod.whoop.com/oauth/oauth2/auth");
		expect(Object.fromEntries(url.searchParams)).toEqual({
			response_type: "code",
			client_id: "test-client-id",
			redirect_uri: `${ORIGIN}/oauth/callback`,
			scope:
				"offline read:profile read:body_measurement read:cycles read:recovery read:sleep read:workout",
			state: expect.stringMatching(/^[0-9a-f]{64}$/),
		});
		expect(put).toHaveBeenCalledWith(`oauth:state:${stateOf(response)}`, "1", {
			expirationTtl: 600,
		});
		expect(stateOf(await start())).not.toBe(stateOf(response));
	});

	it("shows strangers a token form and starts only with the right token", async () => {
		const form = await send("/oauth/start");
		expect(form.status).toBe(200);
		expect(await form.text()).toContain('type="password"');

		const post = (token: string) =>
			send("/oauth/start", { method: "POST", body: new URLSearchParams({ token }) });
		expect((await post("wrong")).status).toBe(401);
		expect((await post("test-mcp-token")).status).toBe(302);
	});
});

describe("/oauth/callback", () => {
	it("exchanges the code, stores tokens, and accepts each state only once", async () => {
		const calls = mockWhoop({ [TOKEN_ROUTE]: tokenResponse(1) });
		const path = `/oauth/callback?code=abc&state=${stateOf(await start())}`;

		const response = await send(path);
		expect(response.status).toBe(200);
		expect(Object.fromEntries(new URLSearchParams(await calls[0]?.text()))).toEqual({
			grant_type: "authorization_code",
			code: "abc",
			redirect_uri: `${ORIGIN}/oauth/callback`,
			client_id: "test-client-id",
			client_secret: "test-client-secret",
		});
		expect(await storedTokens()).toEqual({
			access_token: "access-1",
			refresh_token: "refresh-1",
			expires_at: NOW + 3_600_000,
		});
		expect(await response.text()).not.toContain("access-1");

		expect((await send(path)).status).toBe(400);
		expect(calls).toHaveLength(1);
	});

	it.each([
		["missing", "code=abc"],
		["unknown", `code=abc&state=${"a".repeat(64)}`],
		["malformed", "code=abc&state=<script>"],
	])("rejects a state that is %s without calling WHOOP", async (_, query) => {
		const calls = mockWhoop({ [TOKEN_ROUTE]: tokenResponse(1) });
		const response = await send(`/oauth/callback?${query}`);
		expect(response.status).toBe(400);
		expect(await response.text()).not.toContain("<script>");
		expect(calls).toHaveLength(0);
		expect(await storedTokens()).toBeNull();
	});

	it("stores nothing when the user declines", async () => {
		const calls = mockWhoop({});
		const state = stateOf(await start());
		const response = await send(`/oauth/callback?error=access_denied&state=${state}`);
		expect(response.status).toBe(400);
		expect(calls).toHaveLength(0);
	});

	it("stores nothing when WHOOP omits the refresh token", async () => {
		mockWhoop({ [TOKEN_ROUTE]: { ...tokenResponse(1), refresh_token: undefined } });
		const state = stateOf(await start());
		expect((await send(`/oauth/callback?code=abc&state=${state}`)).status).toBe(502);
		expect(await storedTokens()).toBeNull();
	});
});

describe("token refresh", () => {
	const bearer = (request: Request) => request.headers.get("Authorization");
	/** A protected route that accepts only the given access token. */
	const only = (token: string, json: unknown) => (request: Request) =>
		bearer(request) === `Bearer ${token}`
			? Response.json(json)
			: new Response(null, { status: 401 });
	const refreshes = (calls: Request[]) => calls.filter((call) => call.method === "POST");

	it("refreshes on 401, saves the rotated pair, and retries once", async () => {
		await connect(1);
		const calls = mockWhoop({
			"GET /v2/user/profile/basic": only("access-2", profile),
			[TOKEN_ROUTE]: tokenResponse(2),
		});
		expect((await callTool("get_user_profile")).data).toEqual(profile);
		expect(calls.map(bearer)).toEqual(["Bearer access-1", null, "Bearer access-2"]);
		expect(Object.fromEntries(new URLSearchParams(await calls[1]?.text()))).toEqual({
			grant_type: "refresh_token",
			refresh_token: "refresh-1",
			client_id: "test-client-id",
			client_secret: "test-client-secret",
			scope: "offline",
		});
		expect(await storedTokens()).toMatchObject({
			access_token: "access-2",
			refresh_token: "refresh-2",
		});
	});

	it("gives up after one retry", async () => {
		await connect(1);
		const calls = mockWhoop({
			"GET /v2/user/profile/basic": only("never", profile),
			[TOKEN_ROUTE]: tokenResponse(2),
		});
		const { isError, data } = await callTool("get_user_profile");
		expect(isError).toBe(true);
		expect(data.error).toMatchObject({ code: "reauthorization_required", status: 401 });
		expect(calls).toHaveLength(3);
	});

	it("refreshes an expired token before using it", async () => {
		await connect(1, NOW + 30_000);
		const calls = mockWhoop({
			"GET /v2/user/profile/basic": only("access-2", profile),
			[TOKEN_ROUTE]: tokenResponse(2),
		});
		expect((await callTool("get_user_profile")).isError).toBe(false);
		expect(calls.map(bearer)).toEqual([null, "Bearer access-2"]);
	});

	it("refreshes once for parallel requests", async () => {
		await connect(1);
		const page = (record: unknown) => only("access-2", { records: [record], next_token: null });
		const calls = mockWhoop({
			"GET /v2/cycle": page(cycle()),
			"GET /v2/recovery": page(recovery()),
			"GET /v2/activity/sleep": page(sleep()),
			"GET /v2/activity/workout": page(workout()),
			[TOKEN_ROUTE]: tokenResponse(2),
		});
		expect((await callTool("get_daily_readiness")).data.recovery.score_pct).toBe(44);
		expect(refreshes(calls)).toHaveLength(1);
	});

	it("does not repeat a failed refresh when parallel 401s arrive late", async () => {
		await connect(1);
		const late = (ms: number) => async () => {
			await scheduler.wait(ms);
			return new Response(null, { status: 401 });
		};
		const calls = mockWhoop({
			"GET /v2/cycle": late(0),
			"GET /v2/recovery": late(30),
			"GET /v2/activity/sleep": late(60),
			"GET /v2/activity/workout": late(90),
			[TOKEN_ROUTE]: () => new Response(null, { status: 500 }),
		});
		expect((await callTool("get_daily_readiness")).data.error.code).toBe("whoop_error");
		await scheduler.wait(150);
		expect(refreshes(calls)).toHaveLength(1);
	});

	it("uses the winner's tokens after losing a refresh race to another request", async () => {
		await connect(1);
		mockWhoop({
			"GET /v2/user/profile/basic": only("access-2", profile),
			[TOKEN_ROUTE]: async () => {
				await connect(2);
				return Response.json({ error: "invalid_grant" }, { status: 400 });
			},
		});
		expect((await callTool("get_user_profile")).data).toEqual(profile);
	});

	it("asks for reconnection when the refresh token is dead, without leaking tokens", async () => {
		await connect(1);
		mockWhoop({
			"GET /v2/user/profile/basic": only("never", profile),
			[TOKEN_ROUTE]: () => Response.json({ error: "invalid_grant" }, { status: 400 }),
		});
		const { data, text } = await callTool("get_user_profile");
		expect(data.error.code).toBe("reauthorization_required");
		expect(text).not.toMatch(/access-1|refresh-1|test-client-secret/);
	});

	it("retries a failed KV write so the rotated refresh token is not lost", async () => {
		await connect(1);
		mockWhoop({
			"GET /v2/user/profile/basic": only("access-2", profile),
			[TOKEN_ROUTE]: tokenResponse(2),
		});
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(env.WHOOP_KV, "put").mockRejectedValueOnce(new Error("KV PUT failed: 429"));
		expect((await callTool("get_user_profile")).isError).toBe(false);
		expect((await storedTokens())?.refresh_token).toBe("refresh-2");
	});

	it("explains how to connect when there are no tokens", async () => {
		const calls = mockWhoop({});
		expect((await callTool("get_user_profile")).data.error.code).toBe("not_connected");
		expect(calls).toHaveLength(0);
	});
});
