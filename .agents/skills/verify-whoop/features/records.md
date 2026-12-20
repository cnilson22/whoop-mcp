# Remote access to WHOOP records

A client discovers tools and reads raw WHOOP data.

## Sub-features
- Initialization, tool discovery, reads by ID, list filters and cursor paging.

## How to get to it (user POV)
- Connect to /mcp with the owner bearer and use tools/list then tools/call.

## Driving it with Vitest
Preconditions: run the doctor.
- Run `npm test -- test/worker.test.ts test/whoop.test.ts`. Require the SDK connection, null argument handling, version negotiation, exact v2 paths, cursor translation and bounded errors to pass.

## Gotchas
- WHOOP requests use nextToken. Tool arguments and responses use next_token.
