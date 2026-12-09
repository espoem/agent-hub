# ADR-0004: Graceful daemon shutdown on SIGTERM

- **Status:** Accepted
- **Date:** 2026-12-09
- **Scope:** `server.ts`, `src/core/shutdown.ts`

## Context

The daemon's signal handler stopped the scheduler, killed warm children, closed the store, and then called `server.close(cb)`. `server.close` waits for every open connection, and SSE streams and keep-alive clients never end, so the process hung and callers (`agent-hub daemon stop`, launchd) had to send `SIGKILL`. Closing the store before the listener also let in-flight requests touch a closed database.

## Decision

Introduce `createGracefulShutdown`:

1. stop accepting new connections and close idle ones;
2. give in-flight requests a 3 s grace period;
3. destroy whatever remains (`closeAllConnections`), run cleanup exactly once (scheduler, warm pool, store, daemon lock), and exit `0`.

The returned handler is idempotent across repeated signals.

## Consequences

- Requests longer than 3 s are cut; SSE clients reconnect. This is preferable to a hung daemon.
- Warm daemons still get `SIGTERM` from `warmPool.shutdownAll()`; they are not waited on.
- `daemon stop` no longer needs a `SIGKILL` escalation in the normal case.
