# ADR-0005: Decay breaker rows on success instead of deleting them

- **Status:** Accepted
- **Date:** 2026-12-09
- **Scope:** `src/core/store.ts`

## Context

`HubStore.recordSuccess` deleted the breaker row. `trips` drives the cooldown escalation (`base * 2^(trips-1)`), and `last_error` is what the UI and operators see, so one success erased both the backoff evidence and the failure text. The health probe only recovers `half-open` rows, and `listBreakers()` feeds the UI, so a retained closed row is observable rather than clutter.

## Decision

On success, close and decay the row instead of deleting it:

- `failures = 0`, `trips = 0`, `open_until = 0`, `updated_at = now`;
- `last_error` is kept;
- `breaker.recovered` is still emitted only when the row had trips.

## Consequences

- The next incident starts from a fresh backoff instead of inheriting an escalation from an earlier one.
- The UI can still show the last error for a closed breaker.
- Trip history for audit lives in the event log (`breaker.open` / `breaker.recovered`), not in the mutable row.
