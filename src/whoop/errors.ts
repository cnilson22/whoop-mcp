export interface StructuredErrorPayload {
  error: {
    code: string;
    message: string;
    status?: number;
    retry_after_seconds?: number;
  };
}

interface WhoopErrorOptions {
  status?: number;
  retryAfterSeconds?: number;
}

/** Messages are shown to LLM clients: say what to do next, and never include tokens or secrets. */
export class WhoopApiError extends Error {
  readonly code: string;
  readonly status: number | undefined;
  readonly retryAfterSeconds: number | undefined;

  constructor(code: string, message: string, options: WhoopErrorOptions = {}) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.status = options.status;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }

  toStructuredPayload(): StructuredErrorPayload {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.status !== undefined && { status: this.status }),
        ...(this.retryAfterSeconds !== undefined && { retry_after_seconds: this.retryAfterSeconds })
      }
    };
  }
}

/** Logs no messages or stacks: JSON parse errors and upstream errors can quote tokens. */
export function logError(event: string, error: unknown): void {
  console.error({
    event,
    error_name: error instanceof Error ? error.name : typeof error,
    ...(error instanceof WhoopApiError && { code: error.code, status: error.status })
  });
}

export class WhoopNotAuthorizedError extends WhoopApiError {
  constructor(reason: string) {
    super("whoop_not_authorized", `${reason} The server owner must open /oauth/start on this server to reconnect WHOOP.`, {
      status: 401
    });
  }
}

export class WhoopRateLimitError extends WhoopApiError {
  constructor(retryAfterSeconds?: number) {
    const wait = retryAfterSeconds === undefined ? "Wait at least 60 seconds" : `Wait ${retryAfterSeconds} seconds`;
    super("whoop_rate_limited", `WHOOP rate limit reached. ${wait} before retrying.`, { status: 429, retryAfterSeconds });
  }
}

export class WhoopNotFoundError extends WhoopApiError {
  constructor(path: string) {
    super("whoop_not_found", `WHOOP has no record at ${path}. Check the ID against the matching list tool.`, { status: 404 });
  }
}

export class WhoopValidationError extends WhoopApiError {
  constructor(message: string) {
    super("invalid_request", message, { status: 400 });
  }
}
