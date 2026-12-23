# ADR-0006: Gate completion on recorded verifier evidence

- **Status:** Accepted
- **Date:** 2026-12-11
- **Scope:** `src/core/taskService.ts`, `src/core/dag.ts`, `src/core/workspace.ts`, `src/core/laneCheck.ts`, `src/core/types.ts`, `src/core/contextFirewall.ts`

## Context

Completion could happen without evidence. The stop-check computed `verifier_required` for medium+ writes, then only logged a warning and chained a verifier whose result was never re-checked; the task completed on the builder result alone. DAG nodes bypassed `dispatchAndPersistTask` entirely, so no stop-check ran at all, and the post-diff high-risk evaluation was event-only after the DAG status was already fixed. The virtual verification gate fabricated `ok: true` checks for worktrees without `package.json`, which satisfied the stop-check's `gatePassed` shortcut with no executable evidence. The default DAG template had no verifier node.

## Decision

- **Honest gates.** `runVerificationGate` in virtual or package-less worktrees reports `passed: false` with `Not run` summaries. Nothing executable ran, so nothing reports a pass.
- **Blocking stop-check.** After an auto-chained verifier, dispatch re-evaluates the stop-check by context so the chained run counts as fresh evidence. A still-failing required check blocks direct completion (`policy.verifier_blocked`, task `failed`) unless the task goes through patch approval (the human gate) or the caller explicitly sets `autoVerify: false`.
- **DAG evidence gate.** After all waves, a DAG whose combined diff requires verification fails with escalation reason `verifier_required` unless a real gate passed or a verifier node completed in a later wave than the last writing node.
- **Verifier in the default template.** `buildDefaultDagTemplate` now runs `verify` (role `verifier`) after `impl-worker` and before `integrator`.

Thresholds are unchanged: single-file diffs under 30 changed lines stay exempt, and `gatePassed` from a real gate run still satisfies the check. The change is that required evidence is now enforced instead of advisory, and simulated evidence no longer counts as real.

## Consequences

- Medium+ writes without a passing gate or fresh verifier no longer complete silently; they fail with `verifier_required` and a recorded event.
- Callers that relied on virtual gate passes must run a real gate or a verifier; simulator-based flows keep working for small diffs and approval-gated patches.
- DAGs that write at medium+ scale need a verifier node in a later wave (the default template now provides one).
- Rollback is a revert of this commit; no schema migration is involved beyond the new escalation reason value.
