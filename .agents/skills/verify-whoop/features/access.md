# Access and consent

The owner grants access once and clients keep reading across token rotation.

## Sub-features
- Bearer gate, OAuth state, consent, automatic refresh.

## How to get to it (user POV)
- Request /oauth/start as the owner, complete /oauth/callback and call /mcp.

## Driving it with Vitest
Preconditions: run the doctor.
- Run `npm test -- test/worker.test.ts`. Require not_connected before consent, denied and reused state rejection, and one persisted rotated pair after simultaneous failures.

## Gotchas
- Only the most recent start is valid. The mock consent response replaces a real WHOOP login.
