export type ErrorCode =
	| "invalid_input"
	| "not_connected"
	| "reauthorization_required"
	| "misconfigured"
	| "forbidden"
	| "not_found"
	| "rate_limited"
	| "whoop_error"
	| "network_error"
	| "token_storage_failed";

/** An expected failure whose code, message and details are safe to show to the MCP client. */
export class WhoopError extends Error {
	constructor(
		readonly code: ErrorCode,
		message: string,
		readonly details: { status?: number; retry_after_seconds?: number } = {},
	) {
		super(message);
		this.name = "WhoopError";
	}

	toJSON() {
		return { error: { code: this.code, message: this.message, ...this.details } };
	}
}

/** Builds the 429 error from `Retry-After` or WHOOP's `X-RateLimit-Reset` (both in seconds). */
export function rateLimited(headers: Headers): WhoopError {
	const raw = headers.get("Retry-After") ?? headers.get("X-RateLimit-Reset");
	const seconds = raw && /^\d+$/.test(raw.trim()) ? Number(raw) : undefined;
	return new WhoopError(
		"rate_limited",
		`WHOOP rate limit reached (default 100 requests/minute, 10,000/day). ${
			seconds === undefined ? "Wait a minute" : `Wait ${seconds} seconds`
		} before retrying.`,
		{ status: 429, ...(seconds !== undefined && { retry_after_seconds: seconds }) },
	);
}

/** `fetch` with a timeout, turning connection failures into a structured error. */
export async function fetchWhoop(url: string, init: RequestInit): Promise<Response> {
	try {
		return await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
	} catch {
		throw new WhoopError("network_error", "Could not reach WHOOP, or it timed out. Try again.");
	}
}
