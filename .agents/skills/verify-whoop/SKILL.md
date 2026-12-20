---
name: verify-whoop
description: Check WHOOP MCP HTTP, OAuth and coaching changes in an isolated Worker with synthetic WHOOP traffic.
---

## Launch

From the project root with Node 22.19+ run `npm ci`. Each Vitest run bundles the entry point and starts its own loopback Miniflare instance with temporary KV and SQLite state. No shared port, developer app, live secrets or deployment required.

## Doctor

Run `npm test -- test/worker.test.ts -t 'protects MCP'`. Require a pass. A listen error means the runner needs loopback access.

## Drive

Choose a journey from [the feature map](features/README.md). The Worker suite drives public routes, intercepts outbound traffic and checks the stored pair after consent and refresh. Run `npm run verify` for the full gate.

## Evidence

Run `npm test -- --reporter=verbose > whoop-proof.log 2>&1`. Check the exit status and inspect the ignored log for the journey names and results. Report skipped cases. The test outbound service supplies synthetic WHOOP responses and records requests for assertions. The build only bundles locally. Neither proves live account access.

## Cleanup

Vitest disposes its own runtime in afterEach. Keep whoop-proof.log after exit. Never stop another developer's Worker.

## Helpers

The executable entry points are npm scripts in package.json. Update the matching feature file in the same change when behavior changes.
