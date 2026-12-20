import * as z from "zod/v4";
import { defaultFetch, type Env, type FetchLike } from "../env";
import { loadTokens, refreshWhoopTokens, type StoredTokens } from "../oauth";
import { WhoopApiError, WhoopNotAuthorizedError, WhoopNotFoundError, WhoopValidationError } from "./errors";
import { whoopFetch } from "./http";
import {
  bodyMeasurementSchema,
  cycleSchema,
  paginatedSchema,
  recoverySchema,
  sleepSchema,
  userProfileSchema,
  workoutSchema,
  type WhoopBodyMeasurement,
  type WhoopCycle,
  type WhoopPaginatedResponse,
  type WhoopRecovery,
  type WhoopSleep,
  type WhoopUserProfile,
  type WhoopWorkout
} from "./types";

const BASE_URL = "https://api.prod.whoop.com/developer/v2";
const MAX_PAGE_SIZE = 25;
// Default and ceiling. Keeps one call well inside the 50 subrequests the Workers free tier allows.
const MAX_PAGES = 20;
const REFRESH_MARGIN_MS = 60_000;
const PEER_REFRESH_WAITS_MS = [250, 750];

export interface CollectionParams {
  start?: string;
  end?: string;
  limit?: number;
  next_token?: string;
  fetch_all?: boolean;
  /** Only used with `fetch_all`. */
  max_pages?: number;
}

export interface CollectionResult<T> {
  records: T[];
  count: number;
  pages_fetched: number;
  next_token: string | null;
  /**
   * True when `fetch_all` hit its page cap with more data left; resume from `next_token`.
   * Also true, with a null `next_token`, when WHOOP repeated a token and paging cannot continue.
   */
  truncated: boolean;
}

export interface WhoopClientDeps {
  fetch?: FetchLike;
  /** Cancels WHOOP reads. Token refreshes ignore it, since abandoning one loses the rotated token. */
  signal?: AbortSignal;
  /** Keeps the Worker alive until a token refresh is stored, even if the caller disconnects. */
  waitUntil?: (promise: Promise<unknown>) => void;
}

const isoDateTime = z.iso.datetime({ offset: true });
const isoDate = z.iso.date();

export const isDateOnly = (value: string): boolean => isoDate.safeParse(value).success;

/** Parses an ISO-8601 date (midnight UTC) or a timestamp with an explicit offset to epoch ms. */
export function parseIso(value: string, name: string): number {
  if (!isDateOnly(value) && !isoDateTime.safeParse(value).success) {
    throw new WhoopValidationError(
      `'${name}' must be an ISO-8601 date (2026-01-31) or timestamp with offset (2026-01-31T08:00:00Z).`
    );
  }
  return Date.parse(value);
}

export class WhoopClient {
  private readonly fetchImpl: FetchLike;
  private tokens: StoredTokens | undefined;
  private inFlightLoad: Promise<StoredTokens | null> | undefined;
  private inFlightRefresh: Promise<StoredTokens> | undefined;

  constructor(
    private readonly env: Env,
    private readonly deps: WhoopClientDeps = {}
  ) {
    this.fetchImpl = deps.fetch ?? defaultFetch;
  }

  getUserProfile(): Promise<WhoopUserProfile> {
    return this.get("/user/profile/basic", userProfileSchema);
  }

  getBodyMeasurement(): Promise<WhoopBodyMeasurement> {
    return this.get("/user/measurement/body", bodyMeasurementSchema);
  }

  getCycles(params: CollectionParams = {}): Promise<CollectionResult<WhoopCycle>> {
    return this.getCollection("/cycle", cycleSchema, params);
  }

  async getCycleById(cycleId: number): Promise<WhoopCycle> {
    return this.get(`/cycle/${cycleIdSegment(cycleId)}`, cycleSchema);
  }

  getRecovery(params: CollectionParams = {}): Promise<CollectionResult<WhoopRecovery>> {
    return this.getCollection("/recovery", recoverySchema, params);
  }

  async getCycleRecovery(cycleId: number): Promise<WhoopRecovery> {
    return this.get(`/cycle/${cycleIdSegment(cycleId)}/recovery`, recoverySchema);
  }

  getSleep(params: CollectionParams = {}): Promise<CollectionResult<WhoopSleep>> {
    return this.getCollection("/activity/sleep", sleepSchema, params);
  }

  async getSleepById(sleepId: string): Promise<WhoopSleep> {
    return this.get(`/activity/sleep/${uuidSegment(sleepId, "sleep_id")}`, sleepSchema);
  }

  getWorkouts(params: CollectionParams = {}): Promise<CollectionResult<WhoopWorkout>> {
    return this.getCollection("/activity/workout", workoutSchema, params);
  }

  async getWorkoutById(workoutId: string): Promise<WhoopWorkout> {
    return this.get(`/activity/workout/${uuidSegment(workoutId, "workout_id")}`, workoutSchema);
  }

  // --- Requests ----------------------------------------------------------------------------

  private async getCollection<T extends z.ZodType>(
    path: string,
    recordSchema: T,
    params: CollectionParams
  ): Promise<CollectionResult<z.infer<T>>> {
    const query = collectionQuery(params);
    const maxPages = params.fetch_all ? (params.max_pages ?? MAX_PAGES) : 1;
    if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > MAX_PAGES) {
      throw new WhoopValidationError(`'max_pages' must be an integer from 1 to ${MAX_PAGES}.`);
    }

    const schema = paginatedSchema(recordSchema);
    const records: z.infer<T>[] = [];
    const seenTokens = new Set<string>(params.next_token ? [params.next_token] : []);
    let nextToken: string | null = null;
    let repeated = false;
    let pages = 0;
    do {
      if (nextToken) query.set("nextToken", nextToken);
      const qs = query.toString();
      const page: WhoopPaginatedResponse<z.infer<T>> = await this.get(qs.length > 0 ? `${path}?${qs}` : path, schema);
      records.push(...page.records);
      nextToken = page.next_token || null;
      pages++;
      if (nextToken && seenTokens.has(nextToken)) {
        // Returning the token would send the caller around the same loop.
        nextToken = null;
        repeated = true;
        break;
      }
      if (nextToken) seenTokens.add(nextToken);
    } while (nextToken && pages < maxPages);

    return {
      records,
      count: records.length,
      pages_fetched: pages,
      next_token: nextToken,
      truncated: repeated || Boolean(params.fetch_all && nextToken)
    };
  }

  private async get<T extends z.ZodType>(path: string, schema: T): Promise<z.infer<T>> {
    let tokens = await this.currentTokens();
    let result = await this.send(path, tokens);
    if (result.status === 401) {
      tokens = await this.refresh(tokens);
      result = await this.send(path, tokens);
    }

    const pathname = path.split("?")[0]!;
    if (result.status === 401) throw new WhoopNotAuthorizedError("WHOOP rejected a freshly refreshed access token.");
    if (result.status === 403) {
      throw new WhoopNotAuthorizedError(`WHOOP denied access to ${pathname}; the connection is missing a required scope.`);
    }
    if (result.status === 404) throw new WhoopNotFoundError(pathname);
    if (result.status === 400) {
      throw new WhoopApiError("whoop_bad_request", `WHOOP rejected the parameters for ${pathname}. Check dates and next_token.`, {
        status: 400
      });
    }
    if (!result.ok) {
      throw new WhoopApiError("whoop_api_error", `WHOOP returned HTTP ${result.status} for ${pathname}. Retry shortly.`, {
        status: result.status
      });
    }
    const parsed = schema.safeParse(result.body);
    if (!parsed.success) {
      const fields = parsed.error.issues.slice(0, 5).map((issue) => issue.path.join(".") || "(root)").join(", ");
      throw new WhoopApiError("whoop_invalid_response", `WHOOP returned an unexpected shape for ${pathname} at: ${fields}.`, {
        status: 502
      });
    }
    return parsed.data;
  }

  private send(path: string, tokens: StoredTokens) {
    return whoopFetch(
      this.fetchImpl,
      `${BASE_URL}${path}`,
      { method: "GET", headers: { Authorization: `Bearer ${tokens.access_token}`, Accept: "application/json" } },
      this.deps.signal
    );
  }

  // --- Tokens ------------------------------------------------------------------------------

  private async currentTokens(): Promise<StoredTokens> {
    if (!this.tokens) {
      this.inFlightLoad ??= loadTokens(this.env).finally(() => (this.inFlightLoad = undefined));
      const loaded = await this.inFlightLoad;
      if (!loaded) throw new WhoopNotAuthorizedError("WHOOP is not connected yet.");
      // A concurrent caller may have loaded and already refreshed while we waited on KV.
      this.tokens ??= loaded;
    }
    return isExpiring(this.tokens) ? this.refresh(this.tokens) : this.tokens;
  }

  /** Single-flight: concurrent callers share one refresh, because WHOOP refresh tokens are single-use. */
  private async refresh(stale: StoredTokens): Promise<StoredTokens> {
    if (this.tokens && this.tokens.access_token !== stale.access_token) return this.tokens;
    if (!this.inFlightRefresh) {
      const refresh = this.refreshOnce(stale)
        .then((tokens) => (this.tokens = tokens))
        .finally(() => (this.inFlightRefresh = undefined));
      this.inFlightRefresh = refresh;
      this.deps.waitUntil?.(refresh.catch(() => undefined));
    }
    return this.inFlightRefresh;
  }

  private async refreshOnce(stale: StoredTokens): Promise<StoredTokens> {
    const stored = (await loadTokens(this.env)) ?? stale;
    if (stored.access_token !== stale.access_token && !isExpiring(stored)) return stored;
    try {
      return await refreshWhoopTokens(this.env, this.fetchImpl, stored);
    } catch (error) {
      if (!(error instanceof WhoopNotAuthorizedError)) throw error;
      // shortcut: KV has no locks, so a parallel Worker request may have spent this refresh token first.
      // Wait briefly for its result; move refresh into a Durable Object if this proves too weak.
      for (const ms of PEER_REFRESH_WAITS_MS) {
        await new Promise((resolve) => setTimeout(resolve, ms));
        const peer = await loadTokens(this.env);
        if (peer && peer.access_token !== stored.access_token && !isExpiring(peer)) return peer;
      }
      throw error;
    }
  }
}

function isExpiring(tokens: StoredTokens): boolean {
  return tokens.expires_at <= Date.now() + REFRESH_MARGIN_MS;
}

/** WHOOP v2 cycle IDs are signed; real ones are often negative. */
function cycleIdSegment(id: number): string {
  if (!Number.isSafeInteger(id) || id === 0) throw new WhoopValidationError("'cycle_id' must be a non-zero integer.");
  return String(id);
}

function uuidSegment(id: string, name: string): string {
  if (!z.guid().safeParse(id).success) {
    throw new WhoopValidationError(`'${name}' must be a WHOOP v2 UUID. Numeric v1 IDs are not supported.`);
  }
  return id;
}

function collectionQuery(params: CollectionParams): URLSearchParams {
  const { start, end, next_token } = params;
  const limit = params.limit ?? (params.fetch_all ? MAX_PAGE_SIZE : undefined);
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE)) {
    throw new WhoopValidationError(`'limit' must be an integer from 1 to ${MAX_PAGE_SIZE}.`);
  }
  const startMs = start === undefined ? undefined : parseIso(start, "start");
  const endMs = end === undefined ? undefined : parseIso(end, "end");
  // WHOOP treats a missing end as now.
  if (startMs !== undefined && startMs >= (endMs ?? Date.now())) {
    throw new WhoopValidationError("'start' must be earlier than 'end' (which defaults to now).");
  }

  const query = new URLSearchParams();
  if (limit !== undefined) query.set("limit", String(limit));
  if (startMs !== undefined) query.set("start", new Date(startMs).toISOString());
  if (endMs !== undefined) query.set("end", new Date(endMs).toISOString());
  if (next_token) query.set("nextToken", next_token);
  return query;
}
