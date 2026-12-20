import type { Env } from "../../src/env";

export class MockKV {
  readonly store = new Map<string, string>();
  readonly ttls = new Map<string, number | undefined>();
  private readonly expiries = new Map<string, number>();
  failNextPut = false;

  async get(key: string, type?: "json"): Promise<unknown> {
    if ((this.expiries.get(key) ?? Infinity) <= Date.now()) await this.delete(key);
    const value = this.store.get(key) ?? null;
    return value !== null && type === "json" ? JSON.parse(value) : value;
  }

  async put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void> {
    if (this.failNextPut) {
      this.failNextPut = false;
      throw new Error("KV PUT failed: 429 Too Many Requests");
    }
    this.store.set(key, value);
    this.ttls.set(key, options?.expirationTtl);
    if (options?.expirationTtl === undefined) this.expiries.delete(key);
    else this.expiries.set(key, Date.now() + options.expirationTtl * 1000);
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
    this.expiries.delete(key);
  }

  tokens(): Record<string, unknown> | null {
    const value = this.store.get("whoop:tokens");
    return value ? (JSON.parse(value) as Record<string, unknown>) : null;
  }

  seedTokens(overrides: Record<string, unknown> = {}): void {
    this.store.set(
      "whoop:tokens",
      JSON.stringify({
        access_token: "access-0",
        refresh_token: "refresh-0",
        token_type: "bearer",
        scope: "offline read:profile",
        expires_at: Date.now() + 3_600_000,
        updated_at: new Date().toISOString(),
        ...overrides
      })
    );
  }
}

export const MCP_TOKEN = "test-mcp-token-0123456789";

export function createEnv(overrides: Partial<Env> = {}): { env: Env; kv: MockKV } {
  const kv = new MockKV();
  const env: Env = {
    WHOOP_KV: kv as unknown as KVNamespace,
    MCP_AUTH_TOKEN: MCP_TOKEN,
    WHOOP_CLIENT_ID: "client-id",
    WHOOP_CLIENT_SECRET: "client-secret",
    ...overrides
  };
  return { env, kv };
}

export const ctx = {
  waitUntil: () => undefined,
  passThroughOnException: () => undefined
} as unknown as ExecutionContext;
