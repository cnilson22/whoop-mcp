# whoop-mcp

A remote [MCP](https://modelcontextprotocol.io) server that gives AI agents read-only access to one person's WHOOP data. It runs on Cloudflare Workers (free tier), speaks Streamable HTTP, and covers the WHOOP v2 user, cycle, recovery, sleep and workout endpoints, plus two compact summary tools for coaching.

## Architecture

```text
MCP client ── Bearer token ──> Worker /mcp ── OAuth access token ──> WHOOP API v2
Browser ────> /oauth/start ──> WHOOP login ──> /oauth/callback ──> Workers KV (tokens)
```

| Route | Auth | Purpose |
|---|---|---|
| `GET /health` | none | Liveness check |
| `GET`, `POST /oauth/start` | MCP token | Starts the WHOOP login |
| `GET /oauth/callback` | one-time `state` | Stores the WHOOP tokens |
| `/mcp` | MCP token | MCP endpoint |

| Path | Contents |
|---|---|
| `src/index.ts` | Routing |
| `src/auth.ts` | Bearer token check |
| `src/responses.ts` | JSON error response |
| `src/oauth.ts` | WHOOP login, token refresh and KV storage |
| `src/mcp/server.ts` | Tool definitions |
| `src/whoop/` | API client, schemas, errors and summaries |

The server is stateless: each request gets a fresh MCP server. It supports the 2026-07-28 MCP protocol and the older `initialize` handshake. Both get plain `application/json` responses. Clients must still list `application/json` and `text/event-stream` in `Accept`, as the protocol requires. `GET` and `DELETE` on `/mcp` return `405`, because there are no sessions.

### Security model

- **Single user.** Anyone holding `MCP_AUTH_TOKEN` can read all the WHOOP data. Use a long random value.
- `/mcp` and `/oauth/start` both require the token, compared in constant time. Without that check on `/oauth/start`, a visitor could link their own WHOOP account in place of yours.
- `/mcp` checks the `Origin` header. It accepts requests without one (normal for non-browser clients), from the Worker's own origin, from `http://localhost` and `http://127.0.0.1` on any port, and from `ALLOWED_ORIGINS`. Any other origin gets `403`. The server sends no CORS headers, so web pages on other origins still cannot read its responses without a proxy.
- The OAuth `state` is 32 random bytes, expires after 10 minutes and is deleted on first use.
- A login started from the browser form must finish in the same browser. A short-lived `HttpOnly` cookie proves it, and KV stores only the cookie's hash. Logins started with a Bearer header skip the cookie, because the caller has already proved it holds the token.
- Requests to WHOOP never follow redirects, so a redirect cannot carry a token or the client secret to another host.
- Logs contain only an event name, error type, error code and status. They never contain error messages, which can quote stored tokens.
- WHOOP tokens live only in KV. The Worker sends only `GET` requests to the WHOOP data API.
- Secrets are Worker secrets. `.dev.vars` is ignored by git.

### Limits

- **Token refresh.** WHOOP refresh tokens are single-use, and KV has no locks. Calls within one request share a refresh. If two separate requests refresh at once, the loser waits about a second for the winner's tokens. If it still fails, retry the call.
- **Eventual consistency.** A KV write can take 60 seconds or more to reach other Cloudflare locations. For that long, a client elsewhere may see old tokens and get `whoop_not_authorized` just after a refresh or a reconnect. Wait a minute and retry before you reconnect. For the same reason, deleting a used `state` is not instant everywhere; WHOOP's own single-use codes cover that gap.
- **Subrequests.** The free tier allows 50 per request. `get_weekly_trends` stops after 8 pages per collection, so at most 32 page requests, which leaves room for KV, a token refresh and retries. `fetch_all` stops after 20 pages (500 records at the default page size). Both set `truncated: true` when data is left out.
- **WHOOP rate limits.** The defaults are 100 requests per minute and 10,000 per day.

## Tools

All tools are read-only. Parameters are optional unless marked required.

| Tool | Parameters | Returns |
|---|---|---|
| `get_daily_readiness` | none | Latest day: recovery and zone, HRV, resting heart rate, SpO2, skin temperature, sleep, strain, workouts |
| `get_weekly_trends` | `days` (1-90, default 7), `end_date` | Average, min and max per metric, workout volume, day-by-day table |
| `get_user_profile` | none | Name, email, user ID |
| `get_body_measurement` | none | Height, weight, max heart rate |
| `get_cycles` | list parameters | Cycles (WHOOP days) with strain |
| `get_cycle_by_id` | `cycle_id` (required) | One cycle |
| `get_recovery` | `cycle_id`, or list parameters | One cycle's recovery, or a list |
| `get_sleep` | list parameters | Sleeps and naps with stages |
| `get_sleep_by_id` | `sleep_id` (required) | One sleep |
| `get_workouts` | list parameters | Workouts with strain and heart rate zones |
| `get_workout_by_id` | `workout_id` (required) | One workout |

**List parameters**

| Parameter | Meaning |
|---|---|
| `start` | Inclusive. ISO-8601 date (midnight UTC) or timestamp with offset |
| `end` | Exclusive. Same format; defaults to now |
| `limit` | Records per page, 1-25 (WHOOP defaults to 10) |
| `next_token` | Continues from a previous response |
| `fetch_all` | Follows `next_token` automatically |

**How summaries count**

- Naps and unscored records are left out of averages. A metric with no data is `null`.
- The day in progress appears in `daily` but not in strain statistics, because its strain is incomplete.
- A day is dated by wake-up day (the primary sleep's end time in the cycle's own timezone, falling back to cycle end or today if no primary sleep exists), so staying up past midnight still attributes Monday's metrics to Monday without colliding with Tuesday.
- `end_date` is the last local day included, and `days` counts back from it. A timestamp means the local day containing it; timestamps more than 5 minutes in the future are rejected.
- A workout counts toward the cycle it started in, so the daily counts add up to the total.

**Errors** come back as tool results with `isError: true`:

```json
{ "error": { "code": "whoop_rate_limited", "message": "WHOOP rate limit reached. Wait 30 seconds before retrying.", "status": 429, "retry_after_seconds": 30 } }
```

Arguments that break a tool's input schema, such as `days: 91`, return a plain-text validation message instead.

## Setup

You need Node 22.19 or later, a Cloudflare account and a WHOOP account.

### 1. Create the KV namespace

```sh
npm install
npx wrangler login
npx wrangler kv namespace create WHOOP_KV
```

Copy the printed ID into `wrangler.jsonc`, replacing `REPLACE_WITH_KV_NAMESPACE_ID`. `preview_id` is only used by `wrangler dev --remote`; delete that line if you don't need it.

### 2. Deploy

```sh
npm run deploy
```

Note the URL it prints, such as `https://whoop-mcp.<your-subdomain>.workers.dev`. The server rejects every MCP request until you set the secrets.

### 3. Create the WHOOP app

1. Sign in at [developer.whoop.com](https://developer.whoop.com) and open the Developer Dashboard.
2. Create an app.
3. Set the Redirect URL to exactly `https://whoop-mcp.<your-subdomain>.workers.dev/oauth/callback`.
4. Select these scopes: `read:profile`, `read:body_measurement`, `read:cycles`, `read:recovery`, `read:sleep`, `read:workout`. The server also requests `offline`, which WHOOP requires for refresh tokens; select it if the dashboard lists it.
5. Copy the Client ID and Client Secret.

### 4. Set the secrets

Generate the MCP token and save it in a password manager:

```sh
openssl rand -base64 32
```

Each command prompts for its value:

```sh
npx wrangler secret put MCP_AUTH_TOKEN
npx wrangler secret put WHOOP_CLIENT_ID
npx wrangler secret put WHOOP_CLIENT_SECRET
```

If you use a custom domain, the redirect URL follows the address you open. To pin it, set `WHOOP_REDIRECT_URI` under `vars` in `wrangler.jsonc`, and always open `/oauth/start` on that same host; otherwise the login cookie will not match.

Optional: to let browser apps on other origins pass the `Origin` check, set `ALLOWED_ORIGINS` under `vars` to a comma-separated list, such as `https://app.example.com,https://other.example.com`. Most setups do not need it.

### 5. Connect WHOOP

Open `https://whoop-mcp.<your-subdomain>.workers.dev/oauth/start`, enter the MCP token and approve access. Do this again if a tool ever reports `whoop_not_authorized`.

## Connect a client

Every client needs the same two values:

- URL: `https://whoop-mcp.<your-subdomain>.workers.dev/mcp`
- Header: `Authorization: Bearer <MCP_AUTH_TOKEN>`

**Grok Bot.** Add a custom MCP connector (`AddMcpServer`) with the name `whoop`, the URL above, Streamable HTTP transport and the `Authorization` header. Field names may differ between versions.

**T3 Code.** Ask an agent: "Add an MCP server named whoop at `<URL>` with a Bearer token; ask me for the token." The agent requests the token in a private card, then calls `t3_mcp_server_update` with:

```json
{
  "name": "whoop",
  "server": {
    "url": "https://whoop-mcp.<your-subdomain>.workers.dev/mcp",
    "headers": { "Authorization": { "secretRef": "<from request_secret>", "prefix": "Bearer " } }
  }
}
```

Do not paste the token into chat.

**Check the connection:**

```sh
curl https://whoop-mcp.<your-subdomain>.workers.dev/mcp \
  -H "Authorization: Bearer $MCP_AUTH_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

## Development

```sh
cp .dev.vars.example .dev.vars   # then fill in the values
npm run dev                      # http://localhost:8787, with local KV
npm run check                    # typecheck, lint and tests
npm run deploy:dry-run           # bundle without deploying
```

To connect WHOOP locally, also register `http://localhost:8787/oauth/callback` as a redirect URL, if WHOOP accepts it for your app. The tests use fixtures and never contact WHOOP.
