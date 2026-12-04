# ADR-0001: Orchestrating integration and isolated coordinator context

- **Status:** Proposed
- **Date:** 2026-12-04
- **Scope:** `agent-hub` core (`src/core/*`, `src/transports/mcpServer.ts`, `config/agents.json`), SQLite schema, and canonical project instructions (`AGENTS.md`, `.agents/`)

## Context

`agent-hub` currently operates as a singleton Express 5 and MCP/A2A/ACP multi-harness coordinator backed by `node:sqlite` WAL (`data/agent-hub.sqlite`), `config/agents.json`, per-vendor FIFO ToS queues (`src/core/tosCompliance.ts`), git worktree and OS/microVM sandboxing (`src/core/sandbox.ts`), Kahn-based DAG execution (`src/core/dag.ts`), and declarative `RoutingPolicyRule` matching (`src/core/policies.ts`).

Separately, `~/.gemini/config/skills/orchestrating/` (`SKILL.md`, `defaults.yaml`, `schema.json`, `references/{patterns,delegation-policy,model-policy,harnesses}.md`) defines a harness-neutral orchestration contract governing role specialization, model family and effort selection, context isolation, cross-family independent review, anonymized PoLL juries, anti-parallelism stop rules, and deterministic lane ownership (`~/.agents/tools/lane-check.ts`).

Running `orchestrating` purely as an uncompiled markdown skill leaves enforcement to prompt compliance, cannot share runtime state across harnesses, and mixes orchestration mechanics with the human-facing root session. Integrating the `orchestrating` contract directly into `agent-hub` turns prompt-level conventions into deterministic runtime invariants while keeping the human root session compact.

## Contract gap analysis

| Capability area | `orchestrating` contract (`defaults.yaml`, `schema.json`, `references/*`) | Current `agent-hub` state (`config/agents.json`, `src/core/*`, `src/transports/mcpServer.ts`) | Target gap to close |
| :--- | :--- | :--- | :--- |
| **Role types and profiles** | `14 role_types` (`dispatcher`, `orchestrator`, `scout`, `researcher`, `planner`, `architect`, `implementer`, `verifier`, `reviewer`, `juror`, `challenger`, `integrator`, `advisor`, `designer`) plus `visual` profile (`role_type: scout`, `capabilities: [visual]`), `read_only`, `ownership`, `artifact_mode`, `allowed_artifact_modes` | 4 coarse roles (`architect`, `coder`, `scout`, `council`) in `config/agents.json`; no `read_only` flag, no `capabilities` slicing, no `ownership` or `artifact_mode` contract | First-class 14-role registry plus `visual` capability profile with `read_only` and artifact validation |
| **Models, families, and tiers** | 18 `allowed_models` mapped to 13 `modelFamily` values, 8 `frontier_models`, 3 tiers (`cheap`, `standard`, `capable`), 7 runtime definitions (`antigravity`, `opencode`, `pi`, `amp`, `copilot`, `claude-code`, `codex`) with `tier_map`, `models`, `fallbacks`, `spawn_parent` | `AgentConfig.models` is a flat `string[]` used only by `openrouter` and `local-llm`; CLI agents hardcode model flags inside `args`; no `modelFamily` or tier routing | Model catalog with `modelFamily`, tier mapping, runtime adapters, and `.local.yaml` override merge |
| **Effort resolution and clamping** | 7-step deterministic precedence: `task override`, `model entry effort (agent.models / runtime.fallbacks)`, `effort.by_model`, `agent.effort`, `effort.by_role_type`, `effort.by_tier`, `effort.default`, clamped to `effort.allowed_by_model` and runtime `effort_map` | No `effort` type, resolver, or runtime `effort_map` (`thinkingLevel`, `reasoning_effort`) | Pure `resolveModelAndEffort()` resolver and per-runtime CLI/API flag injection |
| **Routes and context modes** | `routes` (`inline`, `ephemeral`, `durable`), `context_mode` (`minimal_handoff`, `decision_context`, `independent_review`, `blind_eval`), `prompts.roles` (14), `prompts.model_groups` (8) | `ExecutionRequest` has `strategy` (`fallback`, `race`, `council`) and `HandoffCapsule`, with no `route` or `context_mode` projection | Route dispatcher (`inline`, `ephemeral`, `durable`) and strict `buildContextEnvelope()` firewall |
| **Independent and blind review** | Multi-family cross-family `reviewer`/`challenger`; `blind_eval` PoLL `juror` panel (`cheap`/`standard`, 3 to 4 disjoint families, `Candidate-A/B/C` labels, max 2 fresh rounds); zero author `model`/`family`, `git log`, commit messages, or CoT in reviewer prompts; post-fallback collision re-dispatch | `runCouncilStrategy` (`src/core/runner.ts`) leaks member names in `### Pohled #N (${o.by})`, does not anonymize candidates, tracks no author `model`/`family`, and performs no disjoint-family check | Coordinator-side `provenance_ledger` and `review_rounds` with `Candidate-X` anonymization and author-collision guard |
| **Nesting depth and `read_only`** | `max_depth: 5` (hop 5 is a leaf); only `orchestrator` on `durable` route has `can_nest: true`; `verifier` executes tests read-only with working-tree invariance check | `defaults.maxDepth: 2` globally (`config/agents.json`); `mcpServer.ts` blocks at `depth >= maxDepth` regardless of role; no `read_only` diff-invariance check | Role-gated nesting (`can_nest && route === 'durable' && depth < 5`) and `git status --porcelain` invariance enforcement for `read_only` roles |
| **High-risk, stop rules, and lanes** | 6 `high_risk_triggers` (`security_sensitive`, `public_contract`, `migration`, `architectural`, `broad_scope`, `unresolved_disagreement`) plus `>300` lines, `>5` files, or UI/CLI changes; anti-parallelism stop rules; `lane-check.ts` (`plan`, `audit`, `hook-check`, `stop-check`) | `DEFAULT_ROUTING_POLICIES` in `src/core/policies.ts` has 3 heuristic rules; `dag.ts` runs Kahn waves without `lane-check` disjoint-write or `bugfix`/`sequential_plan` checks | Native `lane-check` (`plan`, `audit`) in `dag.ts` and `sandbox.ts`, `high_risk_triggers` escalation to Pattern 5, Best-of-N `--eval` guard |
| **Clean human root history** | Root acts as lean router and collector receiving compact summaries; raw media, logs, and transcripts stay isolated | `mcpServer.ts` `delegate_role` returns raw `result.text` plus full unified diff; `runFallbackChain` prepends `[handled by: ...]` and `[fallback log: ...]` into `res.text`; `appendUnifiedTurn` stores truncated raw output | Explicit `CompactResultEnvelope` and `EscalationPayload` boundary; full transcripts and provenance isolated in SQLite |
| **Canonical instructions** | `AGENTS.md` and `~/.agents/` or `.agents/` as canonical instruction and skill root | `src/core/sync.ts` treats SQLite `memories` as source and generates `AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, and `.opencode/instructions.md` as equal peer outputs | `AGENTS.md` and `.agents/` as canonical input sources; non-destructive managed blocks; `CLAUDE.md` omitted/non-primary |

## Decision 1: Canonical registry, model families, and 7-step effort resolution

`agent-hub` will adopt a typed orchestration configuration layer (`src/core/orchestrationConfig.ts`) validated by Zod v4 and aligned with `orchestrating/schema.json`:

1. **14 canonical `role_types` and capability profiles.** Extend role definitions beyond `architect`, `coder`, `scout`, and `council` to support all 14 `role_types` (`dispatcher`, `orchestrator`, `scout`, `researcher`, `planner`, `architect`, `implementer`, `verifier`, `reviewer`, `juror`, `challenger`, `integrator`, `advisor`, `designer`) plus capability-tagged agent entries (such as `visual` with `role_type: 'scout'` and `capabilities: ['visual']`). Each agent config specifies `model_tier` (`cheap | standard | capable`), `read_only`, `routing` (`routes`, `default_route`, `context_mode`, `ownership`, `artifact_mode`, `can_nest`, `allowed_artifact_modes`), and `models` (ordered `ModelId | { model, effort }`).
2. **Model catalog and local overrides.** Support `allowed_models` (`Record<ModelId, ModelFamily>`), `frontier_models`, `runtimes` (`antigravity`, `opencode`, `pi`, `amp`, `copilot`, `claude-code`, `codex`) with `tier_map`, `models`, `fallbacks`, `effort_map`, and `spawn_parent`, plus `prompts.roles` and `prompts.model_groups`. Merge project/user overrides (`~/.agents/orchestrating.local.yaml` or `.agents/orchestration.local.yaml`) using deep-merge for maps and list replacement, matching `orchestrating` semantics while keeping existing `config/agents.json` agent binaries and ToS quotas intact.
3. **Deterministic 7-step `effort` resolution and clamping.** Implement a pure function `resolveModelAndEffort(cfg, runtimeId, agentId, override?)` executing in exact precedence order:
   1. Explicit task override (`req.effort`)
   2. Selected model entry's `effort` in `agent.models` or `runtime.fallbacks`
   3. `effort.by_model[modelId]`
   4. `agent.effort`
   5. `effort.by_role_type[agent.role_type]`
   6. `effort.by_tier[agent.model_tier]`
   7. `effort.default`

   Ordered scale: `['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']`. Clamp the resolved level downward to the highest level present in `effort.allowed_by_model[modelId]` that is less than or equal to the requested level, then map through `runtime.effort_map` when defined (for example `pi`: `none` maps to `"off"`; `codex`: `max` maps to `"xhigh"`).

## Decision 2: Clean human session history and isolated coordinator context

A strict architectural boundary separates the **human-facing root session** from **`agent-hub`'s isolated coordinator context** so the human conversation remains focused on decisions and verified outcomes rather than worker chatter.

```mermaid
flowchart LR
  subgraph HumanRoot["Human-Facing Root Session (Thin Control Plane)"]
    REQ["User Intent / Prompt + Route"]
    OUT["CompactResultEnvelope or EscalationPayload"]
  end

  subgraph HubBoundary["Agent Hub Coordinator Boundary (MCP / HTTP / ACP)"]
    FW["buildContextEnvelope(context_mode) Firewall"]
    FLT["Response Filter & Escalation Gate"]
  end

  subgraph HubState["Isolated Coordinator Context (SQLite WAL: data/agent-hub.sqlite)"]
    WR[("worker_runs (full transcripts, stdout/stderr, tool logs)")]
    PL[("provenance_ledger (model, family, tier, effort, hop, depth)")]
    RR[("review_rounds (Candidate-X mapping, juror scores, rounds)")]
    ART[("Artifact Paths, Diffs & Gate Reports")]
  end

  REQ --> FW --> WR & PL
  WR & PL & RR & ART --> FLT --> OUT
```

### Boundary contract

1. **State kept strictly inside coordinator SQLite storage.**
   - `worker_runs`: Full worker prompt, raw stdout/stderr transcript, tool invocation summaries, exit codes, `route`, `context_mode`, `depth`, `parent_run_id`, and `artifact_paths`.
   - `provenance_ledger`: Author `model`, `family`, `tier`, `effort`, `runtime`, `harness`, `hop`, and fallback history for every worker and artifact.
   - `review_rounds`: Round index (`1` or `2`), review pattern (`independent_review` or `blind_eval`), randomized anonymization map (`Candidate-A` to `worker_run_id`), juror rubric scores, file/line evidence, and `unresolved_disagreement` flags.
   - Raw bulky artifacts (full unified diffs, test logs, media extractions) stored by path or task record, never inlined into root chat responses by default.
2. **Payloads crossing to the human-facing root session.**
   - `CompactResultEnvelope` (normal completion):
     - `taskId`, `contextId`, `status` (`completed` or `failed`), `route`, `roleType`.
     - `summary`: concise distilled conclusion, stripped of `[handled by: ...]`, `[fallback log: ...]`, and raw worker transcripts.
     - `changedFiles`: paths only; diffs are fetched on demand through `task_inspect`, Web UI, or MCP App.
     - `verification`: `passed`, `failed`, or `skipped`, check names, and exit codes.
     - `artifactRefs`: paths or URIs to inspect full logs or diffs on demand.
   - `EscalationPayload` (emitted only when human action is required):
     - `reason`: `'patch_approval'` (`INPUT_REQUIRED`), `'high_risk_gate'`, `'unresolved_disagreement'` (after max 2 review rounds), or `'budget_tos_hard_stop'`.
     - `options`: bounded choices (`approve`, `reject`, `revise`, or competing candidate summaries) with one clear recommendation and rollback note.
     - `conflictSummary` and `gateSummary` without raw transcript dumps.
3. **`context_mode` prompt firewall (`buildContextEnvelope`).**
   - `minimal_handoff`: Goal, constraints, file paths, and expected deliverable.
   - `decision_context`: Settled parent decisions and boundaries from `memories` and `handoffs`.
   - `independent_review`: Raw diff or artifact paths, original requirements or spec, and deterministic verification evidence ONLY. Deterministically strips author `model`, author `family`, commit messages, `git log`, PR descriptions, author reasoning/CoT, and fallback traces.
   - `blind_eval`: Anonymized `Candidate-A`, `Candidate-B`, `Candidate-C` payloads (randomized order stored only in `review_rounds`) plus fixed scoring rubric, with zero author provenance.
4. **On-demand inspection.** Full transcripts, raw diffs, and provenance remain inspectable without polluting root chat via the Web UI, the MCP App (`hub_app_state`), and a dedicated `task_inspect` MCP tool (`include_transcript`, `include_diff`, `include_provenance` flags defaulting to `false` on `delegate_role`).

## Decision 3: Execution governance, cross-family review, and deterministic lanes

1. **Nesting depth (`max_depth: 5`) and `read_only` invariance.**
   - Raise `defaults.maxDepth` from `2` to `5`, but enforce `can_nest` at dispatch time: only `role_type === 'orchestrator'` running on `route === 'durable'` may spawn child workers, and depth `5` is strictly a leaf (`depth < 5`).
   - Enforce `read_only: true` roles (`dispatcher`, `scout`, `researcher`, `verifier`, `reviewer`, `juror`, `challenger`, `advisor`, `visual`) by denying file writes at sandbox/tool policy level and running a post-execution working-tree invariance check (`git status --porcelain` diff against pre-run snapshot) for `verifier` when bash test execution is enabled.
2. **Cross-family and PoLL blind review.**
   - Multi-family runtimes (`opencode`, `pi`, `copilot`): `reviewer` and `challenger` must resolve to a `capable` model whose `modelFamily` differs from the author's `modelFamily` recorded in `provenance_ledger`.
   - Single-family runtimes (`antigravity`, single-provider `claude-code`, `codex`, `amp`): enforce a distinct `model` or `tier` in a fresh isolated session.
   - PoLL `blind_eval` (`juror` panel): select 3 to 4 disjoint-family `cheap` or `standard` models, invoke in `blind_eval` mode, cap remediation at 2 fresh rounds, and escalate to `EscalationPayload` (`unresolved_disagreement`) if blockers persist after round 2.
   - Post-fallback collision check: after any fallback inside `executeAgent` or `runRole`, verify the executed `model` and `family` against the author provenance; if fallback landed on the author's `model` or `family` and another eligible candidate exists, re-dispatch explicitly.
   - Multi-harness parallel invocations remain gated by `tosCompliance.ts` per-vendor FIFO queues (`maxConcurrentCalls: 1` for consumer subscriptions) so cross-family panels execute concurrently across distinct vendors without triggering same-vendor concurrent session bans.
3. **High-risk triggers, anti-parallelism stop rules, and deterministic `lane-check`.**
   - Evaluate `high_risk_triggers` (`security_sensitive`, `public_contract`, `migration`, `architectural`, `broad_scope`, `unresolved_disagreement`) plus diff thresholds (`> 300` changed lines, `> 5` modified files, UI or CLI behavior changes) after implementation waves to trigger Pattern 5 (`Team of reviewers`).
   - Port `lane-check` (`plan`, `audit`, and `stop-check` logic from `~/.agents/tools/lane-check.ts`) into `src/core/laneCheck.ts` and wire it into `dag.ts` and `policies.ts`:
     - Pre-spawn `plan`: reject overlapping write globs, shared lockfiles/manifests (`package.json`, `bun.lock`, `Cargo.lock`, `go.mod`, and peers), same-wave `dependsOn` edges, and parallel splitting of `bugfix` or `sequential_plan` tasks.
     - Post-lane `audit`: verify `git diff --no-renames --name-only <baseRef>` plus untracked files inside each lane worktree stay strictly inside `lane.owns` before integration or merge.
     - Best-of-N (`Pattern 3`) guard: reject Best-of-N requests lacking a runnable deterministic `--eval` command or exceeding `N = 5` without explicit operator override.

## Decision 4: Canonical `AGENTS.md` and `.agents/` instruction sync

`src/core/sync.ts` (`IDEA-16`) currently generates `AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, and `.opencode/instructions.md` symmetrically from SQLite `memories`, overwriting existing files and ignoring `.agents/`. This behavior will be inverted:

1. **Primary canonical sources.** Treat repository `AGENTS.md` and `.agents/` (`.agents/README.md`, `.agents/skills/`, `.agents/rules/`, `.agents/orchestration.local.yaml`) as the authoritative source of truth.
2. **Non-destructive managed sync.** When projecting pinned SQLite `memories` and role/ToS summaries into `AGENTS.md`, update only a fenced block (`<!-- agent-hub:managed:start --> ... <!-- agent-hub:managed:end -->`), preserving all human-authored prose and repository rules outside the block.
3. **Secondary harness projections (no `CLAUDE.md` as primary).** Derive secondary targets (`.github/copilot-instructions.md`, `.opencode/instructions.md`, harness MCP configs in `HARNESS_TARGET_FILES`) from canonical `AGENTS.md`, `.agents/`, and pinned SQLite memories. Remove `CLAUDE.md` from default generated targets so `AGENTS.md` remains the single cross-harness standard.

## Phased rollout and parity exit gate

Rollout proceeds through six dependency-linked implementation phases tracked as GitHub Issues in `espoem/agent-hub`:

1. **Phase 1: Config and effort registry.** `14 role_types`, `modelFamily`, 3 tiers, runtime maps, `.local.yaml` merge, and 7-step `resolveModelAndEffort()` with clamping.
2. **Phase 2: Isolated coordinator context and firewall.** `worker_runs`, `provenance_ledger`, and `review_rounds` SQLite tables; `buildContextEnvelope()`; `CompactResultEnvelope` and `EscalationPayload` root boundary; `task_inspect` tool.
3. **Phase 3: Runner and blind review wiring.** Model and effort injection in `runner.ts`, `orchestrator`-only nesting up to `max_depth: 5`, `read_only` diff-invariance enforcement, cross-family `reviewer` plus PoLL `blind_eval` `juror` panel, and post-fallback collision guard.
4. **Phase 4: Governance and deterministic lane-check.** Native `src/core/laneCheck.ts` wired into `dag.ts` and `sandbox.ts`, anti-parallelism stop rules (`bugfix`/`sequential_plan`, Best-of-N `--eval`), and `high_risk_triggers` auto-escalation.
5. **Phase 5: Canonical `AGENTS.md` and `.agents/` sync.** Update `src/core/sync.ts` to read `AGENTS.md` and `.agents/`, use fenced managed blocks, and omit `CLAUDE.md` from primary generation.
6. **Phase 6: Parity verification and skill retirement gate.** End-to-end parity suite against `orchestrating/schema.json` and `defaults.yaml`, MCP/HTTP/UI parity verification, and dual-run validation.

### Retirement gate for `~/.gemini/config/skills/orchestrating/`

`~/.gemini/config/skills/orchestrating/` will not be retired until all six exit criteria pass in CI (`npm run lint`, `npm test`, `npm run build`):

1. Every rule in `orchestrating/schema.json` and `defaults.yaml` (`14 role_types`, `18 allowed_models`, `13 modelFamily` values, `7 runtimes`, 7-step `effort` plus clamping, `max_depth: 5`, `6 high_risk_triggers`) is covered by deterministic unit tests in `agent-hub`.
2. Automated tests verify zero provenance leakage (`model`, `family`, `git log`, author identity) across `independent_review` and `blind_eval` prompts, plus post-fallback author-collision re-dispatch.
3. Root MCP responses (`delegate_role`, `dag_execute`) return `CompactResultEnvelope` or `EscalationPayload` without raw worker transcripts, while SQLite stores full transcripts, provenance, and review rounds inspectable via `task_inspect` and the Web/MCP App UI.
4. `dag_execute` enforces `lane-check` `plan` and `audit` plus anti-parallelism stop rules on `bugfix` and `sequential_plan` scopes.
5. `sync_instructions` uses `AGENTS.md` and `.agents/` canonically without writing `CLAUDE.md` as a primary file.
6. Dual-run shadow verification across at least two real tasks (one Pattern 1 Builder+Verifier, one Pattern 2/5 parallel high-risk change) demonstrates parity with `orchestrating` behavior.

## Consequences

- **Positive.** Prompt-only rules (`effort` clamping, `independent_review` sanitization, `lane-check`, `max_depth: 5`, `read_only` invariance) become enforceable runtime invariants; human root sessions stay clean and token-efficient; all harnesses share one audited SQLite coordinator state.
- **Negative and trade-offs.** Increases SQLite storage surface (`worker_runs`, `provenance_ledger`, `review_rounds`) and requires retention and compaction rules; adding 14 roles and runtime effort maps expands configuration surface in `config/agents.json` and `src/core/types.ts`, mitigated by `orchestrating/schema.json`-compatible defaults and Zod validation.
