import * as z from "zod";
import { hasValidBearer, isValidToken } from "./auth";
import type { Env } from "./env";
import { fetchWhoop, rateLimited, WhoopError } from "./errors";

const AUTH_URL = "https://api.prod.whoop.com/oauth/oauth2/auth";
const TOKEN_URL = "https://api.prod.whoop.com/oauth/oauth2/token";
// `offline` is what makes WHOOP return a refresh token.
const SCOPES =
	"offline read:profile read:body_measurement read:cycles read:recovery read:sleep read:workout";

const TOKENS_KEY = "whoop:tokens";
const STATE_PREFIX = "oauth:state:";
const STATE_TTL_SECONDS = 600;

export interface TokenSet {
	access_token: string;
	refresh_token: string;
	/** Epoch milliseconds. */
	expires_at: number;
}

const TokenResponse = z.object({
	access_token: z.string().min(1),
	refresh_token: z.string().min(1).optional(),
	expires_in: z.number().positive(),
});

export const loadTokens = (env: Env) => env.WHOOP_KV.get<TokenSet>(TOKENS_KEY, "json");

async function saveTokens(env: Env, tokens: TokenSet): Promise<void> {
	// WHOOP has already invalidated the old refresh token, so a lost write means reconnecting by hand.
	for (const delay of [250, 1000, 0]) {
		try {
			return await env.WHOOP_KV.put(TOKENS_KEY, JSON.stringify(tokens));
		} catch (error) {
			console.error("Saving WHOOP tokens to KV failed", error);
			await scheduler.wait(delay);
		}
	}
	throw new WhoopError(
		"token_storage_failed",
		"WHOOP issued new tokens but they could not be saved to KV. Reconnect at /oauth/start.",
	);
}

async function requestTokens(
	env: Env,
	grant: Record<string, string>,
	previousRefreshToken?: string,
): Promise<TokenSet> {
	const response = await fetchWhoop(TOKEN_URL, {
		method: "POST",
		body: new URLSearchParams({
			...grant,
			client_id: env.WHOOP_CLIENT_ID,
			client_secret: env.WHOOP_CLIENT_SECRET,
		}),
	});
	const body: unknown = await response.json().catch(() => null);

	if (response.status === 429) throw rateLimited(response.headers);
	if (!response.ok) {
		const status = response.status;
		if ((body as { error?: unknown } | null)?.error === "invalid_client") {
			throw new WhoopError(
				"misconfigured",
				"WHOOP rejected the client credentials. Check WHOOP_CLIENT_ID and WHOOP_CLIENT_SECRET.",
				{ status },
			);
		}
		if (status === 400 || status === 401) {
			throw new WhoopError(
				"reauthorization_required",
				"WHOOP rejected the authorization. Reconnect at /oauth/start on this server.",
				{ status },
			);
		}
		throw new WhoopError("whoop_error", `WHOOP token endpoint failed (HTTP ${status}).`, {
			status,
		});
	}

	const parsed = TokenResponse.safeParse(body);
	const refreshToken = parsed.data?.refresh_token ?? previousRefreshToken;
	if (!parsed.success || !refreshToken) {
		throw new WhoopError("whoop_error", "WHOOP returned an incomplete token response.");
	}
	return {
		access_token: parsed.data.access_token,
		refresh_token: refreshToken,
		expires_at: Date.now() + parsed.data.expires_in * 1000,
	};
}

/**
 * Replaces a rejected or expired access token and stores the rotated pair.
 *
 * shortcut: KV has no locks, so two simultaneous refreshes can race. WHOOP accepts only the first;
 * the loser waits for the winner's tokens to appear in KV. Move the refresh into a Durable Object
 * if several clients in different regions ever use one deployment.
 */
export async function refreshTokens(env: Env, rejected: TokenSet): Promise<TokenSet> {
	const current = (await loadTokens(env)) ?? rejected;
	if (current.access_token !== rejected.access_token) return current;

	let next: TokenSet;
	try {
		next = await requestTokens(
			env,
			{ grant_type: "refresh_token", refresh_token: current.refresh_token, scope: "offline" },
			current.refresh_token,
		);
	} catch (error) {
		if (error instanceof WhoopError && error.code === "reauthorization_required") {
			for (const delay of [200, 500, 1000]) {
				await scheduler.wait(delay);
				const latest = await loadTokens(env);
				if (latest && latest.access_token !== current.access_token) return latest;
			}
		}
		throw error;
	}
	await saveTokens(env, next);
	return next;
}

const PAGE_HEADERS = {
	"Cache-Control": "no-store",
	"Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
	"Referrer-Policy": "no-referrer",
	"X-Content-Type-Options": "nosniff",
};

const page = (body: string, status = 200) =>
	new Response(
		`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>WHOOP MCP</title><main><h1>WHOOP MCP</h1>${body}</main></html>`,
		{ status, headers: { ...PAGE_HEADERS, "Content-Type": "text/html; charset=utf-8" } },
	);

const startForm = (status: number, message = "") =>
	page(
		`${message && `<p role="alert">${message}</p>`}<form method="post" action="/oauth/start"><label>MCP auth token <input type="password" name="token" autocomplete="off" required></label> <button>Connect WHOOP</button></form>`,
		status,
	);

/**
 * Sends the owner to WHOOP's consent screen. Starting needs the MCP token (Bearer header, or the
 * form in a browser); otherwise any visitor could replace the stored account with their own.
 */
export async function handleStart(request: Request, env: Env): Promise<Response> {
	if (!(await hasValidBearer(request, env))) {
		if (request.method !== "POST") return startForm(200);
		const form = await request.formData().catch(() => null);
		const token = form?.get("token");
		if (typeof token !== "string" || !(await isValidToken(token, env))) {
			return startForm(401, "That token is not correct.");
		}
	}

	// WHOOP requires at least 8 characters; this is 64 hex characters (256 bits).
	const state = [...crypto.getRandomValues(new Uint8Array(32))]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
	await env.WHOOP_KV.put(STATE_PREFIX + state, "1", { expirationTtl: STATE_TTL_SECONDS });

	const location = new URL(AUTH_URL);
	location.search = new URLSearchParams({
		response_type: "code",
		client_id: env.WHOOP_CLIENT_ID,
		redirect_uri: redirectUri(request),
		scope: SCOPES,
		state,
	}).toString();
	return new Response(null, {
		status: 302,
		headers: { ...PAGE_HEADERS, Location: location.toString() },
	});
}

export async function handleCallback(request: Request, env: Env): Promise<Response> {
	const params = new URL(request.url).searchParams;
	const state = params.get("state") ?? "";
	const stateKey = STATE_PREFIX + state;
	if (!/^[0-9a-f]{64}$/.test(state) || (await env.WHOOP_KV.get(stateKey)) === null) {
		return page("<p>This link is invalid or expired. Start again at /oauth/start.</p>", 400);
	}
	await env.WHOOP_KV.delete(stateKey);

	const code = params.get("code");
	if (!code) return page("<p>WHOOP did not grant access. Start again at /oauth/start.</p>", 400);

	try {
		const tokens = await requestTokens(env, {
			grant_type: "authorization_code",
			code,
			redirect_uri: redirectUri(request),
		});
		await saveTokens(env, tokens);
	} catch (error) {
		if (!(error instanceof WhoopError)) throw error;
		return page(`<p>Connecting failed: ${error.message}</p>`, 502);
	}
	return page("<p>WHOOP is connected. You can close this tab.</p>");
}

const redirectUri = (request: Request) => new URL("/oauth/callback", request.url).toString();
