# whoop-mcp

A remote [MCP](https://modelcontextprotocol.io) server that gives an AI assistant read-only access to one person's [WHOOP](https://www.whoop.com) data. It runs on Cloudflare Workers (free tier), speaks Streamable HTTP, and covers all user data in the WHOOP v2 API plus two compact coaching summaries.

## Architecture

```text
MCP client ──Bearer token──▶ Worker /mcp ──WHOOP token──▶ api.prod.whoop.com/developer/v2
(Grok Bot, T3 Code)            │   ▲
                               ▼   │ tokens, rotated on refresh
Owner's browser ─▶ /oauth/* ─▶ Workers KV
```

| File | Job |
|---|---|
| `src/index.ts` | Routes, bearer check, stateless MCP transport |
| `src/auth.ts` | Constant-time token comparison |
| `src/oauth.ts` | WHOOP sign-in, token storage and refresh |
| `src/whoop.ts` | WHOOP v2 client: pagination, one retry on 401, error mapping |
| `src/tools.ts` | Tool definitions and input validation |
| `src/summaries.ts` | `get_daily_readiness` and `get_weekly_trends` |

| Route | Access |
|---|---|
| `POST /mcp` | `Authorization: Bearer <MCP_AUTH_TOKEN>` |
| `GET` or `POST /oauth/start` | The same token, as a header or typed into the page's form |
| `GET /oauth/callback` | A single-use `state`, valid for 10 minutes |

## Tools

| Tool | Inputs | Returns |
|---|---|---|
| `get_daily_readiness` | none | Current day: recovery, HRV, resting heart rate, SpO2, skin temperature, sleep, strain, workouts from the last 48 hours |
| `get_weekly_trends` | `days` (1-90, default 7) | Average, min and max per metric, workout volume, one row per day |
| `get_user_profile` | none | Name and email |
| `get_body_measurement` | none | Height, weight, max heart rate |
| `get_cycles` | collection inputs | Cycles with day strain |
| `get_cycle_by_id` | `cycle_id` | One cycle |
| `get_recovery` | collection inputs, or `cycle_id` | Recoveries, or one cycle's recovery |
| `get_sleep` | collection inputs, or `cycle_id` | Sleeps and naps, or one cycle's sleep |
| `get_sleep_by_id` | `sleep_id` (UUID) | One sleep |
| `get_workouts` | collection inputs | Workouts |
| `get_workout_by_id` | `workout_id` (UUID) | One workout |

**Collection inputs** (all optional):

- `start` (inclusive) and `end` (exclusive): `2026-12-01`, meaning 00:00 UTC, or `2026-12-01T08:00:00-08:00`.
- `limit`: 1-25 records per page. WHOOP's default is 10.
- `next_token`: from the previous response.
- `fetch_all`: follows every page, up to 500 records. If more remain, the result has `truncated: true` and a `next_token` to continue from.

**How the summaries count:**

- A missing or unscored metric is `null`, never zero and never an older day's value. `get_daily_readiness` explains gaps in `notes`.
- Naps never count as the night's sleep.
- A day is a WHOOP cycle, dated in the wearer's timezone by the day they wake up.
- Today's unfinished strain is left out of the trend statistics.

**Errors** come back as a tool result with `isError: true`:

```json
{"error":{"code":"rate_limited","message":"...","status":429,"retry_after_seconds":37}}
```

| Code | Meaning |
|---|---|
| `invalid_input` | Bad date or range, or WHOOP rejected the parameters |
| `not_connected`, `reauthorization_required` | Open `/oauth/start` |
| `misconfigured` | Wrong WHOOP client id or secret |
| `forbidden` | A permission was not granted |
| `not_found` | WHOOP has no such record |
| `rate_limited` | Wait `retry_after_seconds` |
| `whoop_error`, `network_error` | WHOOP failed or could not be reached |
| `token_storage_failed` | KV rejected the write; reconnect |
| `internal_error` | A bug here; see the Worker logs |

Inputs of the wrong type, such as `days: 91`, are rejected by the MCP SDK with a plain-text message.

## Setup

You need Node.js 22 or later, a free [Cloudflare](https://dash.cloudflare.com/sign-up) account and a WHOOP membership.

### 1. Deploy the Worker

```bash
npm install
npx wrangler login
npx wrangler kv namespace create WHOOP_KV
```

Copy the printed `id` into `wrangler.jsonc`, replacing `REPLACE_WITH_YOUR_KV_NAMESPACE_ID`. Then:

```bash
npm run deploy
```

Note the URL it prints, such as `https://whoop-mcp.<your-subdomain>.workers.dev`. Until step 3 is done, the Worker rejects every request.

### 2. Create the WHOOP app

1. Sign in at the [WHOOP Developer Dashboard](https://developer-dashboard.whoop.com) (documentation: [developer.whoop.com](https://developer.whoop.com)). Create a team if asked.
2. Create an app and select every `read:` scope: `read:profile`, `read:body_measurement`, `read:cycles`, `read:recovery`, `read:sleep`, `read:workout`.
3. Add this redirect URL exactly: `https://whoop-mcp.<your-subdomain>.workers.dev/oauth/callback`
4. Keep the Client ID and Client Secret for the next step.

### 3. Set the secrets

Generate the token your MCP clients will use, and save it in a password manager:

```bash
openssl rand -hex 32
```

Each command below asks for its value, so nothing is written to a file:

```bash
npx wrangler secret put MCP_AUTH_TOKEN
npx wrangler secret put WHOOP_CLIENT_ID
npx wrangler secret put WHOOP_CLIENT_SECRET
```

### 4. Connect WHOOP

Open `https://whoop-mcp.<your-subdomain>.workers.dev/oauth/start`, enter your `MCP_AUTH_TOKEN`, and approve access on WHOOP. The page then says "WHOOP is connected." Tokens refresh by themselves from here on.

### 5. Connect your assistants

Every client needs the same two values:

- URL: `https://whoop-mcp.<your-subdomain>.workers.dev/mcp`
- Header: `Authorization: Bearer <MCP_AUTH_TOKEN>`

**Grok Bot:** add a custom MCP connector (`AddMcpServer`) named `whoop`, with Streamable HTTP as the transport, and the URL and header above.

**T3 Code:** ask an agent to "add the WHOOP MCP server" and give it the URL. It should ask for the token in a private card, never in chat. The saved server looks like this, where `secretRef` comes from that card:

```json
{
  "name": "whoop",
  "server": {
    "url": "https://whoop-mcp.<your-subdomain>.workers.dev/mcp",
    "headers": { "Authorization": { "prefix": "Bearer ", "secretRef": "<from the card>" } }
  }
}
```

To test any client, ask: "What is my WHOOP readiness today?"

## Development

```bash
cp .dev.vars.example .dev.vars   # then fill in the values
npm run dev                      # http://localhost:8787
npm run check                    # typecheck, lint and tests
```

Tests run inside the Workers runtime against a fake WHOOP whose fixtures follow the published API samples. They need no credentials. To sign in to WHOOP locally, also register `http://localhost:8787/oauth/callback` as a redirect URL, if the dashboard allows it.

## Security and limits

- **One person per deployment.** Anyone with `MCP_AUTH_TOKEN` can read the connected WHOOP data. To revoke access, set a new token with `wrangler secret put`.
- **Read-only.** The server sends only `GET` requests to the WHOOP data API.
- **Simultaneous refreshes.** WHOOP refresh tokens work once and KV has no locks. Calls within one request share a refresh. If two separate requests race, the loser waits for the winner's tokens. If KV is slow to show them, that call fails with `reauthorization_required`; retry after a minute before reconnecting.
- **WHOOP rate limits** are 100 requests a minute and 10,000 a day by default. A 90-day trend normally uses about 20.
- **Workers Free** allows 50 outbound requests per call, so `fetch_all` stops at 20 pages and trends at 10 pages per data type.
