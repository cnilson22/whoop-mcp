# Coaching

Read the daily snapshot or trends across local days.

## Sub-features
- Primary sleep, recovery, strain, workout volume and missing scores.

## How to get to it (user POV)
- Call get_daily_readiness or get_weekly_trends via /mcp.

## Driving it with Vitest
Preconditions: run the doctor.
- Run `npm test -- test/worker.test.ts test/coach.test.ts`. Require both MCP summaries and the dated fixture aggregates to pass, including missing recovery and nap-only sleep. Check the sleep lookup by ID, closed-cycle cutoff and workout counts on shared wake dates. Invalid upstream timestamps must produce invalid_response.

## Gotchas
- Only the coach suite freezes the date. Use it for exact historical values.
