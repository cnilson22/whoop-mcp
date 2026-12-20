declare global {
	namespace Cloudflare {
		interface Env {
			WHOOP_KV: KVNamespace;
			MCP_AUTH_TOKEN: string;
			WHOOP_CLIENT_ID: string;
			WHOOP_CLIENT_SECRET: string;
		}
	}
}

export type Env = Cloudflare.Env;
