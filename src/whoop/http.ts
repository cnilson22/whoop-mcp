import type { FetchLike } from "../env";
import { WhoopApiError, WhoopRateLimitError } from "./errors";

const REQUEST_TIMEOUT_MS = 15_000;

export interface WhoopHttpResult {
  status: number;
  ok: boolean;
  /** Parsed JSON, or undefined when the body is not JSON. */
  body: unknown;
}

/** Number("") is 0, so blank headers need their own check. */
function headerSeconds(value: string | null): number | undefined {
  const trimmed = value?.trim() ?? "";
  const seconds = Number(trimmed);
  return trimmed.length > 0 && Number.isFinite(seconds) ? Math.max(0, Math.ceil(seconds)) : undefined;
}

function retryAfterSeconds(headers: Headers): number | undefined {
  const retryAfter = headers.get("Retry-After");
  const seconds = headerSeconds(retryAfter);
  if (seconds !== undefined) return seconds;
  const date = Date.parse(retryAfter ?? "");
  if (!Number.isNaN(date)) return Math.max(0, Math.ceil((date - Date.now()) / 1000));
  // WHOOP documents X-RateLimit-Reset as seconds remaining, not an epoch timestamp.
  return headerSeconds(headers.get("X-RateLimit-Reset"));
}

/** One WHOOP HTTP exchange with a timeout. Network failures, timeouts and 429s become structured errors. */
export async function whoopFetch(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  signal?: AbortSignal
): Promise<WhoopHttpResult> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let response: Response;
  let text: string;
  try {
    response = await fetchImpl(url, {
      ...init,
      // Following a redirect could hand the access token or client secret to another host.
      redirect: "manual",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    });
    text = await response.text();
  } catch {
    if (signal?.aborted) throw new WhoopApiError("request_cancelled", "The request was cancelled.");
    if (timeout.aborted) {
      throw new WhoopApiError("whoop_timeout", "WHOOP did not respond within 15 seconds. Retry shortly.", { status: 504 });
    }
    throw new WhoopApiError("whoop_unreachable", "Could not reach WHOOP. Retry shortly.", { status: 502 });
  }
  if (response.status >= 300 && response.status < 400) {
    throw new WhoopApiError("whoop_unexpected_redirect", "WHOOP answered with an unexpected redirect, which was not followed.", {
      status: 502
    });
  }
  if (response.status === 429) throw new WhoopRateLimitError(retryAfterSeconds(response.headers));

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  return { status: response.status, ok: response.ok, body };
}
