# ADR-0003: Strict inference egress under `deny-all`

- **Status:** Superseded by [ADR-0015](0015-one-isolation-decided-by-the-hub.md), which removes the sandbox backends and network policies
- **Date:** 2026-12-09
- **Scope:** `src/core/types.ts`, `src/core/policies.ts`, `src/core/sandbox.ts`

## Context

`deny-all` network policy still merged each dispatched backend's own inference domains, so a cloud harness could always reach its model API. That is the narrowest allowlist that keeps the harness functional, but it contradicts a literal reading of "deny all" and left the contract unstated.

## Decision

Add `allowInferenceEgress` to `SandboxNetworkPolicy`:

- default (`true` or unset): the inference exception stays, as documented in `policies.ts`.
- `false`: strict mode; backend inference domains are not merged in any network mode. Only local or simulator backends can run under it.

No built-in routing policy sets `false` yet. A role that needs true quarantine opts in through its policy template.

## Consequences

- `deny-all` keeps working with cloud harnesses by default; strict mode is explicit and per role.
- A cloud harness dispatched under strict mode fails fast instead of silently gaining egress.
- `POST /api/sandbox/preview` shows the exact resulting allowlist, so the difference is visible before dispatch.
