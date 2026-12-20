export interface Env {
  WHOOP_KV: KVNamespace;
  MCP_AUTH_TOKEN: string;
  WHOOP_CLIENT_ID: string;
  WHOOP_CLIENT_SECRET: string;
  /** Overrides the default `<request origin>/oauth/callback`. */
  WHOOP_REDIRECT_URI?: string;
  /** Comma-separated browser origins allowed to call /mcp, besides this Worker's own and localhost. */
  ALLOWED_ORIGINS?: string;
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Outbound HTTP used for all WHOOP traffic; tests inject a fake. */
export interface WorkerDeps {
  fetch?: FetchLike;
}

// Wrapped because Workers throws "Illegal invocation" when global fetch is called as a method.
export const defaultFetch: FetchLike = (url, init) => fetch(url, init);
