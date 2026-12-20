# WHOOP MCP

Read one WHOOP account from a remote MCP client. This TypeScript Worker exposes 11 read-only tools over [Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports). Use the two summaries for coaching and the raw tools for the full [WHOOP v2 records](https://developer.whoop.com/api/).

## Verify locally

Use Node 22.19+ (Node 24 recommended) and npm.

```sh
npm ci
npm run verify
```

This runs TypeScript, Biome, Vitest and a Wrangler **dry run**. No credentials are needed. The official MCP client connects to a temporary loopback Worker. Miniflare runs KV and a SQLite Durable Object locally. Tests intercept WHOOP traffic with synthetic fixtures, including simultaneous expired requests and rotated credentials. See [the verification guide](.agents/skills/verify-whoop/SKILL.md) for targeted checks. Live WHOOP consent, edge quotas and individual client installations require a separate live check.

## Architecture

```text
Grok Bot / T3 Code  ── HTTPS + bearer ──>  /mcp  ── GET ──>  WHOOP v2
                                           │
Owner ── bearer ──> /oauth/start       WhoopAuth (one per Worker)
Browser ── WHOOP ──> /oauth/callback ──────┤
                                           ├── KV (state and token pairs)
                                           └── WHOOP OAuth token endpoint
```

- The Worker compares fixed-size SHA-256 digests with Workers' timing-safe primitive. All methods on `/mcp` and `/oauth/start` require the same bearer. The callback accepts a one-use, 256-bit random state with a five-minute KV lifetime. Only the most recent start is valid.
- The [SQLite Durable Object](https://developers.cloudflare.com/durable-objects/platform/pricing/) serializes consent and refresh on Workers Free. It stores the pending state and the active KV key. Fresh random keys avoid overwriting a cached [KV](https://developers.cloudflare.com/kv/concepts/how-kv-works/) value. Each rotation writes both tokens together, switches the pointer, then deletes the previous pair. If cleanup fails twice, an inactive key may remain in KV. The Worker only reads the active pair.
- On the next read within 60 seconds of expiry, the Worker refreshes. A WHOOP 401 triggers one refresh and retry. Concurrent callers reuse the rotated pair. Only OAuth exchanges use POST toward WHOOP. No health records are persisted by the Worker.
- MCP uses stateless JSON responses, supports `initialize`, initialized notifications, `ping`, `tools/list` and `tools/call`, and returns 405 for a standalone GET stream. Use native HTTP clients that omit Origin or send the Worker origin. Responses specify no-store. Keep request tracing off because callback URLs contain short-lived codes.

## Deploy your own Worker

Run these steps only when ready to publish. Use separate resources for each account. Anyone with the MCP bearer can read the account and start reconnection.

1. Install dependencies, run the local checks and sign in with `npx wrangler login`. Choose a unique Worker name in [wrangler.toml](wrangler.toml). In Cloudflare Workers & Pages, confirm your workers.dev subdomain.
2. Run `npx wrangler kv namespace create WHOOP_KV`. Replace the placeholder ID in the existing `[[kv_namespaces]]` entry with the returned namespace ID. Keep one binding. Leave the AUTH binding and SQLite migration in place. See [KV setup](https://developers.cloudflare.com/kv/get-started/).
3. Run `npx wrangler deploy`. Copy the HTTPS origin from Wrangler, for example `https://whoop-mcp.example.workers.dev`. The Worker rejects access until configured.
4. Open the [WHOOP Developer Dashboard](https://developer-dashboard.whoop.com/) and create a team if prompted. Create an app following [WHOOP's guide](https://developer.whoop.com/docs/developing/getting-started/). Register the exact origin plus `/oauth/callback` with no trailing slash. Enable `read:profile`, `read:body_measurement`, `read:cycles`, `read:recovery`, `read:sleep`, and `read:workout`. The Worker also requests `offline` during [consent](https://developer.whoop.com/docs/developing/oauth/) for refresh access.
5. In the Worker settings under Variables and Secrets, add these [encrypted secrets](https://developers.cloudflare.com/workers/configuration/secrets/) and deploy the settings. Use a secure generator for the bearer. Keep client-side credentials in a secret manager. [.dev.vars.example](.dev.vars.example) lists the names only. Never paste credentials into chat, command arguments, source files or logs.

| Name | Value |
| --- | --- |
| `WHOOP_CLIENT_ID` | WHOOP app client ID |
| `WHOOP_CLIENT_SECRET` | WHOOP app secret |
| `WHOOP_REDIRECT_URI` | Exact registered HTTPS callback URL |
| `MCP_AUTH_TOKEN` | Independent random token with at least 32 random bytes, hex encoded, without the Bearer prefix |

### Connect WHOOP once

In a private terminal with the bearer injected as `MCP_AUTH_TOKEN`, replace the sample origin. This prints only the temporary WHOOP consent URL. Keep it private. Do not follow redirects with the owner header.

```sh
ORIGIN=https://whoop-mcp.example.workers.dev
printf 'Authorization: Bearer %s\n' "${MCP_AUTH_TOKEN:?missing bearer}" |
  curl --fail --silent --show-error --header @- --output /dev/null \
    --write-out '%{redirect_url}\n' "$ORIGIN/oauth/start"
```

Open the printed URL in your browser and approve access. Expect **WHOOP connected**. If you cancel, wait too long, revoke access, or lose the active KV pair, start again. Change the Worker bearer and update all clients if the bearer leaks. Revoke WHOOP consent separately to disconnect the account.

## Add a client

Use `https://<your-worker-host>/mcp` with Streamable HTTP. Set the `Authorization` header to `Bearer ` followed by the MCP token. Never give clients a WHOOP token or WHOOP app secret.

- **Grok Bot** — Add a custom server with `AddMcpServer`. Set the name to `whoop`, URL to the MCP URL and add the Authorization header through the private credential field. Keep credentials out of bot prompts. If the client lacks secure header storage, configure a secure connector first.
- **T3 Code** — Ask the agent to register a remote server named `whoop` at the MCP URL. Have it use `request_secret` for the raw token and `t3_mcp_server_update` with `headers.Authorization` set to the resulting secret reference and prefix `Bearer ` (including the space). Use the private input card. Leave client OAuth disabled.

Confirm the client discovers 11 tools. Ask it to call `get_daily_readiness` with `{}`. An HTTP 401 means the client header failed. A tool result with `not_connected` or `oauth_failed` means the owner needs to reconnect WHOOP.

## Tool reference

| Tool | Arguments | Result |
| --- | --- | --- |
| `get_user_profile` | none | ID, name and email |
| `get_body_measurement` | none | Height, weight and maximum heart rate |
| `get_cycles` | list filters | Physiological cycles and day strain |
| `get_cycle_by_id` | `cycle_id` | One cycle |
| `get_recovery` | list filters or `cycle_id` alone | Recovery page or one cycle's recovery |
| `get_sleep` | list filters | Primary sleep and naps |
| `get_sleep_by_id` | `sleep_id` | One sleep activity |
| `get_workouts` | list filters | Workouts including sport and score |
| `get_workout_by_id` | `workout_id` | One workout |
| `get_daily_readiness` | none | Latest cycle, recovery, HRV, RHR, SpO₂, skin temperature, sleep stages and need, day strain and recent workouts |
| `get_weekly_trends` | optional integer `days`, 1–90, default 7 | Daily rows, sample counts, mean, minimum, maximum and workout totals |

Cycle IDs are positive integers or decimal strings. Sleep and workout IDs are v2 UUIDs. List filters are optional. Use ISO timestamps with offsets for `start` and `end`, with start before end. Use `limit` for page size (1–25), `next_token` for a cursor, and `fetch_all` to follow pages. The Worker maps the cursor to WHOOP's `nextToken` parameter. A page contains `records` and `next_token`, which is null at the end. For example, call `get_workouts` with

```json
{"start":"2026-12-01T00:00:00-08:00","end":"2026-12-08T00:00:00-08:00","fetch_all":true}
```

The Worker caps a tool call at 40 WHOOP data requests including retries, across all lists. This leaves headroom under [Workers limits](https://developers.cloudflare.com/workers/platform/limits/). If a large query exceeds the budget, use a shorter range or page manually. Tool results include both structured content and compact JSON text. Failures set `isError` and return an `error` with code, message, status and optional details. On `rate_limited`, wait for `details.retry_after_seconds` if present.

### How summaries count days

Daily readiness joins the latest cycle to its own recovery and non-nap sleep. It prefers the sleep ID on the recovery and looks it up directly if the time window misses it. Missing metrics are null. Naps count separately. Recent workouts cover the cycle plus the preceding 24 hours, up to 25 activities.

Trends date each cycle by local wake date, or by cycle start plus 12 hours when sleep is missing. A new evening cycle may advance the window to tomorrow. Workouts use local start date. Days without any records are omitted. Multiple cycles on one day retain separate rows identified by `cycle_id`. The newest row carries that date’s workouts so each workout counts once. Strain uses completed cycles and workout-minute averages use completed dates. An open day on its own has `n: 0` and null statistics for those two metrics. Workout totals include the current day. Sleep duration sums light, deep and REM time. Each statistic includes its sample count `n`.
