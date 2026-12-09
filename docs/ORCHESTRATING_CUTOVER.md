# Orchestrating Cutover and Deferred Skill Retirement

This runbook defines the **Parity Exit Gate** checklist for retiring `~/.gemini/config/skills/orchestrating/` once Agent Hub proves reliable across live cross-harness runs. Do not remove or archive the host skill until every automated and live shadow verification check below passes.

## 1. Automated Parity Exit Gate

Run the repository verification gate on clean `main` (automated in [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) via `verify`, built-artifact runtime smoke checks, and conditional sandbox smoke steps) before starting any live shadow trial:

```bash
npm run format && npm run lint && npm test && npm run build
```

All suites must pass with zero lint warnings, zero errors, and zero skipped tests, including `src/core/orchestratingParity.test.ts` covering:

- Forward-only **Model Catalog**, `15` **Role Profiles** (`14` `role_types` plus `visual`), canonical **Runtimes**, two-layer **Context Verifier**, fail-closed **Fallback Chain**, 7-step `effort` clamping, `max_depth: 5`, and `6` **High-Risk Triggers**.
- **Context Firewall** isolation, zero author provenance leakage during `independent_review` and `blind_eval` **Review Rounds**, post-fallback author-collision re-dispatch, and **PoLL Jury** evaluation.
- **Transport Parity** across MCP (`coordinate`, `delegate_role`, `dag_execute`, `best_of_n`, `task_inspect`, `hub_app_state`), HTTP REST (`POST /api/coordinate`, `POST /api/tasks/dispatch`, `POST /api/dag/run`, `POST /api/best-of-n`), A2A (`message/send`, `tasks/get`, `tasks/cancel`, `buildAgentCard`), and ACP standalone.
- Low-noise human-session coordination via `coordinate` (`main human session -> coordinator -> subagents/DAG/Best-of-N`), auto-chaining read-only `verifier` when `evaluateStopCheck()` requires verification, and returning one compact `RootTaskEnvelope`.
- Deterministic **Lane Ownership** checks, `bugfix` and `sequential_plan` anti-parallelism stop rules, and canonical `AGENTS.md` plus `.agents/` **Managed Block** sync.

## 2. Live Dual-Run Shadow Verification Checklist

Run both representative cross-harness workloads through Agent Hub while observing live behavior alongside existing workflows:

### Trial A: Builder and Verifier Sequential Loop (Pattern 1)

1. Dispatch a bounded feature or bugfix via `delegate_role` (`role: "implementer"`, `isolate: true`, `require_approval: true`) across two distinct **Runtimes** (for example `claude-code` build followed by `opencode` or `antigravity` verification).
2. Confirm the **Root Session** receives only a **Compact Result Envelope** or an **Escalation Payload** (`patch_approval`), while `task_inspect` and the Web UI show the full **Worker Run** transcript and **Provenance Ledger**.
3. Confirm the verifier run passes `evaluateStopCheck()` before `review_patch` applies changes to the working tree.

### Trial B: Parallel Disjoint-Lane DAG and High-Risk Review (Pattern 2 / Pattern 5)

1. Execute a multi-node DAG via `dag_execute` or `POST /api/dag/run` with at least two parallel write lanes declaring disjoint `owns` globs and one file matching a **High-Risk Trigger** (such as auth, migrations, public contracts, or UI/CLI changes).
2. Confirm pre-spawn `plan` approves disjoint **Lane Ownership**, post-lane `audit` verifies changed paths against `baseCommit`, and cross-family `independent_review` runs with sanitized provenance before staging human approval (`high_risk_gate`).
3. Confirm no raw diffs, internal IDs, or model-author hints leak into the root envelope or anonymized review round.

## 3. Verification Record Template

Record completed shadow trials here before retiring the host skill:

| Trial | Date | Runtimes Exercised | Root Envelope Verified | Human Gate / Stop Check Verified | Result |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Trial A (Pattern 1) | `YYYY-MM-DD` | `...` | Yes / No | Yes / No | Pass / Fail |
| Trial B (Pattern 2/5) | `YYYY-MM-DD` | `...` | Yes / No | Yes / No | Pass / Fail |

## 4. Manual Skill Retirement and Rollback

Execute this step manually only after completing Section 1 and Section 2:

```bash
mkdir -p ~/.gemini/config/skills-archive
mv ~/.gemini/config/skills/orchestrating ~/.gemini/config/skills-archive/orchestrating
```

To restore the skill immediately if any cross-harness workflow regresses:

```bash
mv ~/.gemini/config/skills-archive/orchestrating ~/.gemini/config/skills/orchestrating
```
