# WHOOP MCP — Locked Specification

Source: Collin's grill-me session, 2026-12-19. All bake-off branches build from this exact spec.

## Objective
Build a production-quality, public **TypeScript remote Streamable HTTP MCP server** for the **WHOOP v2 API** (`https://api.prod.whoop.com/developer/v2/`), deployed on **Cloudflare Workers (free tier)** with **Workers KV** for WHOOP OAuth2 token persistence and auto-refresh.

- Repo: public `cnilson22/whoop-mcp` (zero secrets in git).
- Clients: Grok Bot (custom MCP connector), Coach, and T3 Code, reachable from anywhere.

## Transport & Protocol
- MCP Streamable HTTP (`@modelcontextprotocol/sdk` or a compliant Worker handler).
- Support `initialize`, `tools/list`, `tools/call`.
- Compatible with both Grok Bot (`AddMcpServer`) and T3 Code.

## Security
- Single-user Bearer token auth (`Authorization: Bearer <MCP_AUTH_TOKEN>`) required on every MCP endpoint, using constant-time comparison. Reject missing/invalid tokens with `401`.
- WHOOP OAuth2 flow (`/oauth/start`, `/oauth/callback`) with a cryptographic `state` parameter stored in KV with a short TTL to prevent CSRF.
- Automatic token refresh using the stored `refresh_token` in KV (persist rotated refresh tokens cleanly).
- Zero secrets in git. Include `.dev.vars.example` and `wrangler.toml` / `wrangler.jsonc` with clear KV binding placeholders.

## Full WHOOP v2 Read Data Surface (maximize accessible data)
- `get_user_profile` (`/v2/user/profile/basic`)
- `get_body_measurement` (`/v2/user/measurement/body`)
- `get_cycles` and `get_cycle_by_id` (`/v2/cycle`, `/v2/cycle/{cycleId}`) with `start`, `end`, `limit`, `next_token`, and optional `fetch_all` pagination
- `get_recovery` (`/v2/recovery` and cycle recovery) with `start`, `end`, `limit`, `next_token`, and optional `fetch_all`
- `get_sleep` and `get_sleep_by_id` (`/v2/activity/sleep`, `/v2/activity/sleep/{sleepId}`) with `start`, `end`, `limit`, `next_token`, and optional `fetch_all`
- `get_workouts` and `get_workout_by_id` (`/v2/activity/workout`, `/v2/activity/workout/{workoutId}`) with `start`, `end`, `limit`, `next_token`, and optional `fetch_all`
- Handle WHOOP v2 UUID IDs, pagination (`next_token`), `401` auto-refresh-and-retry once, and `429` rate-limit handling with clear structured error messages.
- Read-only: no write endpoints to WHOOP.

## Coach-Ready Summary Tools (low token usage)
- `get_daily_readiness`: fetches latest cycle + recovery + primary sleep + recent workouts and returns a compact, structured readiness snapshot (recovery score, HRV, RHR, SpO2, skin temp, sleep performance/stages/need, day strain, workouts).
- `get_weekly_trends` (configurable `days`, default 7, up to 90): aggregates recovery, HRV, RHR, sleep duration/efficiency/performance, strain, and workout volume with averages, min/max, and day-by-day summary.

## Automated Verification (strict contract/fixture tests — no live WHOOP credentials yet)
Full Vitest suite covering:
1. Bearer auth (missing, wrong, valid).
2. OAuth start/callback state validation + token storage + automatic 401 refresh and retry.
3. All WHOOP v2 endpoints + multi-page `next_token` pagination against realistic WHOOP v2 JSON fixtures.
4. `get_daily_readiness` and `get_weekly_trends`, including edge cases (empty/nap-only sleep, missing recovery, 429 rate limit, invalid date ranges).
5. Full MCP Streamable HTTP round-trip (`initialize` -> `tools/list` -> `tools/call`).

Typecheck (`tsc --noEmit`), lint, and tests must ALL pass with real observed output.

## Docs & Deliverables
- Clean `README.md` with architecture, tool reference, WHOOP Developer Dashboard (`developer.whoop.com`) setup steps, Cloudflare Workers + KV deploy steps, and Grok Bot + T3 Code connection instructions.
- Commit all changes to the assigned branch (`bakeoff/neon`, `bakeoff/astra`, or `bakeoff/opus`) and push the branch to `origin`. **Do NOT merge to `main`.**
- Follow Collin's centralized harness (`~/.agents/AGENTS.md`) as orchestrator. When finished, report a concise summary of what was built, verification results, and trade-offs.

## Bake-off rules
- Identical spec, 3 separate branches (`bakeoff/neon`, `bakeoff/astra`, `bakeoff/opus`).
- Score on the 4 Todoist rubric axes. Merge only the winner to `main`.
- After the winner is picked, Collin creates his WHOOP Developer App, deploys the winner, and connects it to Grok Bot and T3 Code.
