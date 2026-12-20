import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: { configPath: "./wrangler.jsonc" },
			miniflare: {
				// Vitest itself needs Node APIs; the Worker does not.
				compatibilityFlags: ["nodejs_compat"],
				bindings: {
					MCP_AUTH_TOKEN: "test-mcp-token",
					WHOOP_CLIENT_ID: "test-client-id",
					WHOOP_CLIENT_SECRET: "test-client-secret",
				},
			},
		}),
	],
});
