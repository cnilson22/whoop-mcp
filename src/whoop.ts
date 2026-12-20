import type { Env } from "./env";
import { fetchWhoop, rateLimited, WhoopError } from "./errors";
import { loadTokens, refreshTokens, type TokenSet } from "./oauth";

const API_URL = "https://api.prod.whoop.com/developer";
const MAX_PAGE_SIZE = 25;
// Workers Free allows 50 outbound requests per invocation; this leaves room for refresh and retry.
const MAX_PAGES = 20;
const EXPIRY_MARGIN_MS = 60_000;

export interface Page<T> {
	records: T[];
	next_token?: string | null;
}

export interface PageQuery {
	start?: string;
	end?: string;
	limit?: number;
	next_token?: string;
}

type ScoreState = "SCORED" | "PENDING_SCORE" | "UNSCORABLE";

interface Activity {
	start: string;
	end?: string | null;
	timezone_offset: string;
	score_state: ScoreState;
}

export interface Cycle extends Activity {
	id: number;
	score?: {
		strain: number;
		kilojoule: number;
		average_heart_rate: number;
		max_heart_rate: number;
	} | null;
}

export interface Recovery {
	cycle_id: number;
	sleep_id: string;
	score_state: ScoreState;
	score?: {
		user_calibrating: boolean;
		recovery_score: number;
		resting_heart_rate: number;
		hrv_rmssd_milli: number;
		/** Only on WHOOP 4.0 and later. */
		spo2_percentage?: number | null;
		skin_temp_celsius?: number | null;
	} | null;
}

export interface Sleep extends Activity {
	id: string;
	cycle_id: number;
	nap: boolean;
	score?: {
		stage_summary: {
			total_in_bed_time_milli: number;
			total_awake_time_milli: number;
			total_light_sleep_time_milli: number;
			total_slow_wave_sleep_time_milli: number;
			total_rem_sleep_time_milli: number;
			disturbance_count: number;
		};
		sleep_needed: {
			baseline_milli: number;
			need_from_sleep_debt_milli: number;
			need_from_recent_strain_milli: number;
			need_from_recent_nap_milli: number;
		};
		respiratory_rate?: number | null;
		sleep_performance_percentage?: number | null;
		sleep_consistency_percentage?: number | null;
		sleep_efficiency_percentage?: number | null;
	} | null;
}

export interface Workout extends Activity {
	id: string;
	sport_name: string;
	score?: {
		strain: number;
		average_heart_rate: number;
		max_heart_rate: number;
		kilojoule: number;
	} | null;
}

/** Read-only WHOOP v2 client. Create one per incoming request. */
export class WhoopClient {
	#loading?: Promise<TokenSet | null>;
	#tokens?: TokenSet;
	#refreshing?: Promise<TokenSet>;

	constructor(
		private readonly env: Env,
		private readonly ctx: Pick<ExecutionContext, "waitUntil">,
	) {}

	async get<T>(path: string, query: Record<string, string | undefined> = {}): Promise<T> {
		const url = new URL(API_URL + path);
		for (const [key, value] of Object.entries(query)) {
			if (value !== undefined) url.searchParams.set(key, value);
		}
		const send = (tokens: TokenSet) =>
			fetchWhoop(url.toString(), {
				headers: { Authorization: `Bearer ${tokens.access_token}`, Accept: "application/json" },
			});

		const tokens = await this.#currentTokens();
		let response = await send(tokens);
		if (response.status === 401) {
			await response.body?.cancel();
			response = await send(await this.#refresh(tokens));
		}
		if (!response.ok) {
			await response.body?.cancel();
			throw apiError(response);
		}
		try {
			return await response.json<T>();
		} catch {
			throw new WhoopError("whoop_error", "WHOOP returned a response that is not valid JSON.");
		}
	}

	async page<T>(path: string, { next_token, limit, ...range }: PageQuery): Promise<Page<T>> {
		const page = await this.get<Page<T>>(path, {
			...range,
			limit: limit?.toString(),
			nextToken: next_token,
		});
		if (!Array.isArray(page?.records)) {
			throw new WhoopError("whoop_error", "WHOOP returned a page without records.");
		}
		return page;
	}

	/** Follows `next_token`. If `maxPages` is hit, `next_token` is returned so a caller can resume. */
	async all<T>(
		path: string,
		query: Omit<PageQuery, "limit">,
		maxPages = MAX_PAGES,
	): Promise<Page<T> & { truncated: boolean }> {
		const records: T[] = [];
		let next_token = query.next_token;
		for (let fetched = 0; fetched < maxPages; fetched++) {
			const page = await this.page<T>(path, { ...query, next_token, limit: MAX_PAGE_SIZE });
			records.push(...page.records);
			next_token = page.next_token || undefined;
			if (!next_token) break;
		}
		return { records, next_token, truncated: next_token !== undefined };
	}

	async #currentTokens(): Promise<TokenSet> {
		// Shared, so a slow parallel read cannot overwrite tokens that were refreshed meanwhile.
		this.#loading ??= loadTokens(this.env);
		const loaded = await this.#loading;
		this.#tokens ??= loaded ?? undefined;
		if (!this.#tokens) {
			throw new WhoopError(
				"not_connected",
				"No WHOOP account is connected. The owner must open /oauth/start on this server.",
			);
		}
		return this.#tokens.expires_at - Date.now() < EXPIRY_MARGIN_MS
			? this.#refresh(this.#tokens)
			: this.#tokens;
	}

	/** Parallel calls share one refresh, because WHOOP refresh tokens work only once. */
	async #refresh(rejected: TokenSet): Promise<TokenSet> {
		if (this.#tokens && this.#tokens.access_token !== rejected.access_token) return this.#tokens;
		if (!this.#refreshing) {
			this.#refreshing = refreshTokens(this.env, rejected);
			// Finish saving the rotated token even if the MCP client disconnects.
			this.ctx.waitUntil(this.#refreshing.catch(() => {}));
		}
		try {
			this.#tokens = await this.#refreshing;
			return this.#tokens;
		} finally {
			this.#refreshing = undefined;
		}
	}
}

function apiError({ status, headers }: Response): WhoopError {
	switch (status) {
		case 400:
			return new WhoopError("invalid_input", "WHOOP rejected the request parameters.", { status });
		case 401:
			return new WhoopError(
				"reauthorization_required",
				"WHOOP rejected a freshly refreshed token. Reconnect at /oauth/start on this server.",
				{ status },
			);
		case 403:
			return new WhoopError(
				"forbidden",
				"The WHOOP connection lacks permission for this data. Reconnect and grant all scopes.",
				{ status },
			);
		case 404:
			return new WhoopError("not_found", "WHOOP has no record for this request.", { status });
		case 429:
			return rateLimited(headers);
		default:
			return new WhoopError("whoop_error", `WHOOP request failed (HTTP ${status}).`, { status });
	}
}
