# ADR-0001: Orchestrating integration and isolated coordinator context

- **Status:** Accepted (Phases 1–4 settled; Phases 5–6 proposed)
- **Date:** 2026-12-04
- **Updated:** 2026-12-16
- **Scope:** `agent-hub` core (`src/core/*`, `src/transports/mcpServer.ts`, `config/*`), SQLite schema, and canonical project instructions (`AGENTS.md`, `.agents/`)

## Context

`agent-hub` currently operates as a singleton Express 5 and MCP/A2A/ACP multi-harness coordinator backed by `node:sqlite` WAL (`data/agent-hub.sqlite`), `config/agents.json`, per-vendor FIFO ToS queues (`src/core/tosCompliance.ts`), git worktree and OS/microVM sandboxing (`src/core/sandbox.ts`), Kahn-based DAG execution (`src/core/dag.ts`), and declarative `RoutingPolicyRule` matching (`src/core/policies.ts`).

Separately, `~/.gemini/config/skills/orchestrating/` (`SKILL.md`, `defaults.yaml`, `schema.json`, `references/{patterns,delegation-policy,model-policy,harnesses}.md`) defines a harness-neutral orchestration contract governing role specialization, model family and effort selection, context isolation, cross-family independent review, anonymized PoLL juries, anti-parallelism stop rules, and deterministic lane ownership (`~/.agents/tools/lane-check.ts`).

Running `orchestrating` purely as an uncompiled markdown skill leaves enforcement to prompt compliance, cannot share runtime state across harnesses, and mixes orchestration mechanics with the human-facing root session. Integrating the `orchestrating` contract directly into `agent-hub` turns prompt-level conventions into deterministic runtime invariants while keeping the human root session compact.

## Contract gap analysis

| Capability area | `orchestrating` contract (`defaults.yaml`, `schema.json`, `references/*`) | Current `agent-hub` state (`config/agents.json`, `src/core/*`, `src/transports/mcpServer.ts`) | Target gap to close |
| :--- | :--- | :--- | :--- |
| **Role types and profiles** | `14 role_types` (`dispatcher`, `orchestrator`, `scout`, `researcher`, `planner`, `architect`, `implementer`, `verifier`, `reviewer`, `juror`, `challenger`, `integrator`, `advisor`, `designer`) plus `visual` profile (`role_type: scout`, `capabilities: [visual]`), `read_only`, `ownership`, `artifact_mode`, `allowed_artifact_modes` | Overloaded `agents` and `roles` (`architect`, `coder`, `scout`, `council`) in `config/agents.json`; no `read_only` flag, no `capabilities` slicing, no `ownership` or `artifact_mode` contract | Clean separation of **Executor Backend** (`backends`) and **Role Profile** (`roleProfiles`) with all 14 `role_types`, custom role overrides, and zero `coder`/`council` aliases |
| **Models, families, and tiers** | `allowed_models` mapped to `modelFamily` values, `frontier_models`, 3 tiers (`cheap`, `standard`, `capable`), 7 runtime definitions (`antigravity`, `opencode`, `pi`, `amp`, `copilot`, `claude-code`, `codex`) with `tier_map`, `models`, `fallbacks`, `spawn_parent` | Stale 2024-2025 model strings hardcoded in `config/agents.json`, `store.ts`, and `runner.ts`; canonical IDs split with `pi-agent`/`github-copilot` aliases; no `modelFamily` or tier routing | Benchmark-backed `2026-12-04` **Model Catalog** (`gemini-4-neon`, `gemini-4-hydrogen`, `gemini-4-carbon`, `claude-*-5-5`, `opencode`/`copilot`/`pi` models; stale models, `gemini-4-argon`, and `gemini-3.5-flash-lite` excluded), `{ runtime?, model, effort? }` candidates, canonical **Runtime** IDs, custom model registration, and two-layer **Context Verifier** |
| **Effort resolution and clamping** | 7-step deterministic precedence: `task override`, `model entry effort (agent.models / runtime.fallbacks)`, `effort.by_model`, `agent.effort`, `effort.by_role_type`, `effort.by_tier`, `effort.default`, clamped to `effort.allowed_by_model` and runtime `effort_map` | No `effort` type, resolver, or runtime `effort_map` (`thinkingLevel`, `reasoning_effort`) | Pure `resolveModelAndEffort()` resolver with downward clamping, upward floor clamping (`clamped: 'up-to-min'`) when below model minimum, and per-runtime CLI/API flag injection |
| **Routes and context modes** | `routes` (`inline`, `ephemeral`, `durable`), `context_mode` (`minimal_handoff`, `decision_context`, `independent_review`, `blind_eval`), `prompts.roles` (14), `prompts.model_groups` (8) | `ExecutionRequest` has `strategy` (`fallback`, `race`, `council`) and `HandoffCapsule`, with no `route` or `context_mode` projection | Route dispatcher (`inline`, `ephemeral`, `durable`) and strict `buildContextEnvelope()` firewall |
| **Independent and blind review** | Multi-family cross-family `reviewer`/`challenger`; `blind_eval` PoLL `juror` panel (`cheap`/`standard`, 3 to 4 disjoint families, `Candidate-A/B/C` labels, max 2 fresh rounds); zero author `model`/`family`, `git log`, commit messages, or CoT in reviewer prompts; post-fallback collision re-dispatch | `runCouncilStrategy` (`src/core/runner.ts`) leaks member names in `### Pohled #N (${o.by})`, does not anonymize candidates, tracks no author `model`/`family`, and performs no disjoint-family check | **Coordinator Context** `provenance_ledger` and `review_rounds` with `Candidate-X` anonymization, author-collision guard, and guaranteed **Fallback Chain** |
| **Nesting depth and `read_only`** | `max_depth: 5` (hop 5 is a leaf); only `orchestrator` on `durable` route has `can_nest: true`; `verifier` executes tests read-only with working-tree invariance check | `defaults.maxDepth: 2` globally (`config/agents.json`); `mcpServer.ts` blocks at `depth >= maxDepth` regardless of role; no `read_only` diff-invariance check | Role-gated nesting (`can_nest && route === 'durable' && depth < 5`) and `git status --porcelain` invariance enforcement for `read_only` roles |
| **High-risk, stop rules, and lanes** | 6 `high_risk_triggers` (`security_sensitive`, `public_contract`, `migration`, `architectural`, `broad_scope`, `unresolved_disagreement`) plus `>300` lines, `>5` files, or UI/CLI changes; anti-parallelism stop rules; `lane-check.ts` (`plan`, `audit`, `hook-check`, `stop-check`) | `DEFAULT_ROUTING_POLICIES` in `src/core/policies.ts` has 3 heuristic rules; `dag.ts` runs Kahn waves without `lane-check` disjoint-write or `bugfix`/`sequential_plan` checks | Native `lane-check` (`plan`, `audit`) in `dag.ts` and `sandbox.ts`, `high_risk_triggers` escalation to Pattern 5, Best-of-N `--eval` guard |
| **Clean human root history** | Root acts as lean router and collector receiving compact summaries; raw media, logs, and transcripts stay isolated | `mcpServer.ts` `delegate_role` returns raw `result.text` plus full unified diff; `runFallbackChain` prepends `[handled by: ...]` and `[fallback log: ...]` into `res.text`; `appendUnifiedTurn` stores truncated raw output | Explicit `CompactResultEnvelope` and **Escalation Payload** boundary; full transcripts and provenance isolated in SQLite |
| **Canonical instructions** | `AGENTS.md` and `~/.agents/` or `.agents/` as canonical instruction and skill root | `src/core/sync.ts` treats SQLite `memories` as source and generates `AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, and `.opencode/instructions.md` as equal peer outputs | `AGENTS.md` and `.agents/` as canonical input sources; non-destructive managed blocks; `CLAUDE.md` omitted/non-primary |

## Decision 1: Clean domain separation, refreshed extensible catalog, two-layer Context Verifier, and 7-step effort resolution

`agent-hub` will adopt a typed orchestration configuration layer (`src/core/orchestrationConfig.ts`) validated by Zod v4 without backward-compatibility aliases:

1. **Clean separation of Executor Backend and Role Profile.** Replace overloaded `agents`/`roles` terminology (`coder`, `council`, `pi-agent`, `github-copilot`) across `config/`, `src/core/`, `src/ui/`, and tests. **Executor Backends** (`backends`) hold runnable CLI/API details, warm daemon settings, and ToS quotas; **Role Profiles** (`roleProfiles`) hold the 15 built-in profiles (`dispatcher`, `scout`, `researcher`, `visual`, `juror`, `implementer`, `verifier`, `designer`, `orchestrator`, `planner`, `architect`, `reviewer`, `challenger`, `integrator`, `advisor`) spanning the 14 canonical `role_types` plus user-defined custom profiles. Each `RoleProfile` declares ordered candidates using `{ runtime?, model, effort? }` across at least two **Runtimes** (primarily `antigravity`, `claude-code`, and `opencode`, plus `copilot` and `pi`) so no role depends on a single vendor.
2. **Benchmark-backed `2026-12-04` catalog, YAML overrides, and custom models.** Bundle refreshed defaults in TypeScript (`yaml` package added for Node 26 YAML parsing). Remove all legacy 2024-2025 model strings (`qwen3-coder`, `qwen2.5-coder:*`, `deepseek-r1*`, `llama-3.3-70b-instruct:free`, `llama3.1:8b`, `gemma-3-27b-it:free`), exclude `gemini-4-argon` and `gemini-3.5-flash-lite` from built-in defaults, and keep `step-5` off primary role paths. Apply the benchmark-backed `2026-12-04` hierarchy (refreshed `2026-12-18` with `gemini-helium` ahead of `gemini-4-hydrogen`) across built-in **Runtimes** (`antigravity`, `claude-code`, `opencode`, `pi`, `copilot`, `amp`, `codex`, `openrouter`, `local-llm`, `hub-simulator`):
   - `capable`: `antigravity/gemini-4-neon`, `claude-code/claude-opus-5-5`, `opencode/deepseek-v4.1-flash`, `copilot/gpt-6.1-sol`, `pi/deepseek-v4.1-flash`.
   - `standard`: `antigravity/gemini-helium`, `antigravity/gemini-4-hydrogen`, `claude-code/claude-opus-5-5`, `opencode/muse-ember-1.1`, `copilot/gpt-6.1-sol`.
   - `cheap`: `claude-code/claude-haiku-5-5`, `antigravity/gemini-helium` (`low`), `antigravity/gemini-4-hydrogen` (`low`), `opencode/muse-ember-1.1`, `opencode/deepseek-v4.1-flash`.
   Operator allowlists narrow `antigravity` to `gemini-helium`, `gemini-4-neon`, and `gemini-4-hydrogen`, `claude-code` to `claude-opus-5-5` and `claude-haiku-5-5`, and `opencode` to `muse-ember-1.1` and `deepseek-v4.1-flash`; runtime fallbacks and role profiles reference only those models per runtime. Merge overrides in strict order: built-in defaults, `~/.agents/orchestrating.local.{yaml,json}`, then `.agents/orchestration.local.{yaml,json}` (deep-merge maps, replace arrays, cached by file mtime). Overrides may register custom models and custom or extended `RoleProfiles`.
   *Amended 2026-12-24:* no version of the hub merged these overrides, so their unused loader is gone. Roles and backends are changed in `config/agents.json`. A repo-local `.agents/orchestration.local.{yaml,json}` is only checked and summarized in the synced instructions.

   | Profile | Tier | Default effort | Key flags | Ordered `{ runtime?, model, effort? }` candidates |
   | :--- | :--- | :--- | :--- | :--- |
   | `dispatcher` | `cheap` | `low` | `read_only: true` | `opencode/muse-ember-1.1`, `opencode/deepseek-v4.1-flash`, `claude-code/claude-haiku-5-5` |
   | `scout` | `cheap` | `low` | `read_only: true` | `opencode/muse-ember-1.1`, `opencode/deepseek-v4.1-flash`, `claude-code/claude-haiku-5-5`, `antigravity/gemini-helium` (`low`), `antigravity/gemini-4-hydrogen` (`low`) |
   | `researcher` | `cheap` | `low` | `read_only: true` | `opencode/muse-ember-1.1`, `opencode/deepseek-v4.1-flash`, `claude-code/claude-haiku-5-5`, `antigravity/gemini-helium` (`low`), `antigravity/gemini-4-hydrogen` (`low`) |
   | `visual` | `cheap` | `low` | `role_type: scout`, `read_only: true`, `capabilities: ['images']` | `claude-code/claude-haiku-5-5`, `antigravity/gemini-helium` (`low`), `antigravity/gemini-4-hydrogen` (`low`) |
   | `juror` | `cheap` | `low` | `read_only: true`, `context_mode: blind_eval` | `claude-code/claude-haiku-5-5` (`anthropic`), `opencode/deepseek-v4.1-flash` (`deepseek`), `antigravity/gemini-helium` (`low`, `google`), `antigravity/gemini-4-hydrogen` (`low`, `google`) |
   | `implementer` | `standard` | `medium` | `isolate: true`, `requireApproval: true` | `antigravity/gemini-helium`, `opencode/muse-ember-1.1` (`high`), `antigravity/gemini-4-hydrogen` |
   | `verifier` | `standard` | `medium` | `read_only: true` | `antigravity/gemini-helium`, `opencode/deepseek-v4.1-flash` (`high`), `copilot/gpt-6.1-sol` (`high`), `antigravity/gemini-4-hydrogen` |
   | `designer` | `standard` | `medium` | `capabilities: ['images']` | `antigravity/gemini-helium`, `antigravity/gemini-4-hydrogen` |
   | `orchestrator` | `capable` | `medium` | `route: durable`, `can_nest: true` | `antigravity/gemini-helium` (`high`), `antigravity/gemini-4-neon` (`high`), `claude-code/claude-opus-5-5` (`medium`), `opencode/muse-ember-1.1` (`high`), `antigravity/gemini-4-hydrogen` (`high`) |
   | `planner` | `capable` | `high` | `none` | `antigravity/gemini-4-neon`, `claude-code/claude-opus-5-5`, `copilot/gpt-6.1-sol` (`xhigh`) |
   | `architect` | `capable` | `high` | `none` | `antigravity/gemini-4-neon`, `claude-code/claude-opus-5-5`, `pi/deepseek-v4.1-flash` (`high`) |
   | `reviewer` | `capable` | `high` | `read_only: true`, `strategy: council` | `antigravity/gemini-4-neon`, `claude-code/claude-opus-5-5`, `copilot/gpt-6.1-sol` (`xhigh`) |
   | `challenger` | `capable` | `high` | `read_only: true` | `claude-code/claude-opus-5-5`, `antigravity/gemini-4-neon` |
   | `integrator` | `capable` | `high` | `none` | `antigravity/gemini-4-neon`, `claude-code/claude-opus-5-5`, `opencode/muse-ember-1.1` (`high`) |
   | `advisor` | `capable` | `high` | `read_only: true` | `claude-code/claude-opus-5-5`, `antigravity/gemini-4-neon` |
3. **Two-layer deterministic Context Verifier and guaranteed Fallback Chain.**
   - *Layer 1 (Static config invariant verifier)*: Every built-in and custom model must declare `family`, `supportedRuntimes`, `allowedEfforts`, and `capabilities` (`images`, `thinking`). Zod `superRefine` checks referential integrity, guarantees a non-empty verified **Fallback Chain** for every `(roleProfile, runtime)` pair, and enforces >= 2 distinct `family` entries for multi-family `reviewer`/`juror` profiles.
   - *Layer 2 (Runtime catalog verifier)*: A `RuntimeCatalogProvider` interface with live CLI probe adapters (`opencode models`, `pi --list-models`, etc., cached with TTL in SQLite) validates that candidate models exist in the target **Runtime** before dispatch and deterministically skips stale or incompatible models.
   - *Fallback Chain order*: Try `profile.models`, then `runtime.fallbacks[tier]`, then a healthy cross-runtime fallback (preserving `tosCompliance`, `read_only`, and required capabilities), and fail closed with an **Escalation Payload** (`no_valid_model_available`) in production (`hub-simulator` is allowed only in test/simulation mode).
4. **Deterministic 7-step `effort` resolution and clamping.** Implement pure `resolveModelAndEffort(cfg, runtimeId, roleProfileId, override?)` in exact precedence order:
   1. Explicit task override (`req.effort`)
   2. Selected model entry's `effort` in `roleProfile.models` or `runtime.fallbacks`
   3. `effort.by_model[modelId]`
   4. `roleProfile.effort`
   5. `effort.by_role_type[roleProfile.role_type]`
   6. `effort.by_tier[roleProfile.model_tier]`
   7. `effort.default`

   Ordered scale: `['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']`. Clamp downward to the highest level in `allowed_by_model[modelId]` less than or equal to the requested level; if the requested level is below the model's lowest supported level, clamp upward to the minimum allowed level with trace `clamped: 'up-to-min'`. Finally map through `runtime.effort_map` when defined (for example `pi`: `none` maps to `"off"`; `codex`: `max` maps to `"xhigh"`).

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

1. **State kept strictly inside coordinator SQLite storage (`PRAGMA user_version = 3`).**
   - Replace per-commit `PRAGMA user_version = 2` writes in `runInTransaction()` with an explicit startup migration to `user_version = 3` (taking a pre-migration SQLite backup before DDL changes).
   - `worker_runs`: One row per execution attempt (every fallback hop, DAG node, council member, and juror leg, linked by `task_id` and `parent_run_id`) storing the full worker prompt, DLP-redacted stdout/stderr transcripts via `redactSecrets()`, tool invocation summaries, exit codes, `route`, `context_mode`, `depth`, and `artifact_paths`. Cap each transcript at 256 KB (head+tail truncation) and prune rolling retention on startup/maintenance (keep last 500 runs or 30 days).
   - `provenance_ledger`: Author `model`, `family`, `tier`, `effort`, `runtime`, `harness`, `hop`, and fallback history per `worker_run_id` and artifact. Remove `[handled by: ...]` and `[fallback log: ...]` banner mutation from `runner.ts` (`ExecutionResult.fallbackTrace` + `provenance_ledger` hold it structurally instead, with a defensive banner stripper at the envelope boundary).
   - `review_rounds`: Round index (`1` or `2`), pattern (`independent_review` or `blind_eval`), lifecycle status (`in_progress`, `completed`, `escalated`, `aborted`), `crypto.randomInt` Fisher-Yates anonymization map (`Candidate-A/B/C -> worker_run_id`), juror rubric scores, file/line evidence, and `unresolved_disagreement` flags.
   - Raw bulky artifacts (full unified diffs, test logs, media extractions) stored by path or task record, never inlined into root chat responses by default.
2. **Structured root session payloads (`CompactResultEnvelope` & `EscalationPayload`).**
   - All six prose/ad-hoc MCP root tools (`delegate_role`, `delegate_agent`, `dag_execute`, `review_patch`, `hub_status`, `session_handoff`) switch to structured I/O using MCP `outputSchema` and `structuredContent` (with serialized JSON fallback in `content[0].text`), adding lean `task_list` and `task_inspect` while keeping `context_envelope_preview` internal (and keeping human-formatted prose strictly in Web UI / MCP App and human prompts such as `cross-harness-handoff`). HTTP `/api/*`, Web UI, and `hub_app_state` keep rich inspection views alongside the shared `envelope`.
   - `CompactResultEnvelope` (normal completion):
     - `taskId`, `contextId`, `status` (`completed` or `failed`), `route`, `roleType`.
     - `summary`: purely deterministic distilled conclusion (strips banners, fenced diffs/log dumps, and tool chatter; no extra LLM call), capped at ~1,200 characters with a `truncated` flag.
     - `changedFiles`: paths only; diffs are fetched on demand through `task_inspect`, Web UI, or MCP App.
     - `verification`: `passed`, `failed`, or `skipped`, check names, and exit codes.
     - `artifactRefs`: paths or URIs (`task_inspect` references) for logs or diffs on demand.
   - `EscalationPayload` (emitted only when human action is required):
     - `reason`: `'patch_approval'` (`INPUT_REQUIRED`), `'high_risk_gate'`, `'unresolved_disagreement'` (after max 2 review rounds), `'budget_tos_hard_stop'`, or `'no_valid_model_available'` (when the **Fallback Chain** is exhausted in production).
     - `options`: bounded choices (`approve`, `reject`, `revise`, or competing candidate summaries) with one clear recommendation and rollback note.
     - `conflictSummary` and `gateSummary` without raw transcript dumps.
3. **`context_mode` prompt firewall (`buildContextEnvelope`).**
   - Accepts a Zod-validated discriminated union by `context_mode` and returns a structured `ContextEnvelope` (`{ mode, schemaVersion, payload, renderedPrompt, audit: { strippedFields, redactionsCount, leakCheckPassed } }`):
     - `minimal_handoff`: Allowlist `{ goal, constraints[], targetFiles[], expectedDeliverable, cwd? }` — strips parent chat history, prior worker transcripts, and unrelated memories.
     - `decision_context`: Extends `minimal_handoff` with `{ settledDecisions[], boundaries[], handoffSummary? }` from `memories` (`decision`/`constraint`) and structured handoffs — zero raw worker turns.
     - `independent_review`: Allowlist `{ spec, diffHunksOrRefs, artifactPaths[], verificationEvidence[] }`. Uses a code-safe diff-header scrubber that strips git patch preambles above `diff --git` / `--- a/`, `From:`/`Date:`/`Subject:` headers, and trailer lines (`Co-Authored-By:`, `Signed-off-by:`) without mutating `+`/`-`/` ` lines inside `@@` hunks. Fails closed (`ContextFirewallViolationError`) if `[handled by:...]`, `[fallback log:...]`, trailers, or recorded author `model`/`runtime`/`handledBy` appear in any non-diff section.
     - `blind_eval`: Allowlist `{ spec, rubric[], candidates[] }` with `Candidate-A/B/C` labels generated via `crypto.randomInt` Fisher-Yates shuffle (label mapping stored solely in `review_rounds`, never inside `ContextEnvelope`). Fails closed if `< 2` candidates or empty `rubric`, and applies the same code-safe diff-header scrubbing and non-diff leak assertion per candidate.
4. **Progressive-disclosure inspection and active blind-round provenance lock (`task_inspect`).**
   - MCP `task_inspect` accepts `task_id`, `run_id`, or `dag_run_id` with explicit opt-in flags defaulting to `false`: `include_runs`, `include_transcript` (DLP-redacted stdout/stderr + tool summaries paged via `transcript_offset` and `transcript_limit`, 8 KB default, 64 KB max), `include_diff` (optional `file_path` filter), `include_provenance`, and `include_reviews`.
   - **Active blind-round lock**: While any `review_round` for the target task has `status === 'in_progress'`, MCP `task_inspect` returns `provenanceRedacted: true` and withholds author provenance (`model`, `family`, `runtime`, `handledBy`) and `anonymizationMap` until the round reaches a terminal state (`completed`, `escalated`, or `aborted`). HTTP `/api/tasks/:id/inspect`, Web UI, and `hub_app_state` continue to expose full human operator inspection with an explicit `blindReviewActive: true` indicator.

## Decision 3: Execution governance, cross-family review, and deterministic lanes

1. **Pre-dispatch `resolveDispatchPlan()`, runtime flag injection, and Layer 2 catalog probing.**
   - Single pre-dispatch `resolveDispatchPlan()` removes implicit and invalid dispatch states: rejects contradictory requests fail-closed (`readOnly` combined with `requireApproval` or write isolation, disallowed `route` outside `roleProfile.routing.routes`, or unvalidated `effort`), resolves an immutable `{ runtime, backendId, model, family, tier, effort, runtimeEffort, clamped }` plan via `resolveModelAndEffort()` + `resolveFallbackChain()` before spawning, and persists that exact resolved plan in `provenance_ledger` (no post-hoc `cfg.models?.[0]` guessing).
   - Declarative `modelArgs`, `effortArgs`, and `modelPrefix` templates on `ExecutorBackendConfig` replace hardcoded CLI flags (including removing `opencode-go`'s static `--model` arg) and are validated to prevent duplicate flags; API backends (`openrouter`, `local-llm`) inject `reasoning` / `reasoning_effort` only when the resolved catalog model declares `capabilities: ['thinking']`.
   - Bounded Layer 2 `RuntimeCatalogProvider` live probing (3s timeout, 15 min SQLite TTL) strictly skips models absent from a fresh live catalog while falling back gracefully to stale cache or Layer 1 static defaults on probe error or timeout (`catalog.probe_fallback` audit event).
   - Implicit `hub-simulator` fallbacks are removed: `hub-simulator` runs only when explicitly listed in a test or custom `roleProfile.backends` or when `AGENT_HUB_ALLOW_SIMULATOR=1`; production dispatches with zero verified candidates fail closed with `EscalationPayload` (`reason: 'no_valid_model_available'`).
2. **Hardened Nesting Lease (`max_depth: 5`), structured state machine, and `read_only` Working-Tree Invariance.**
   - Extend `worker_runs.status` with `'running'`, inserting each attempt row before spawn and updating to terminal status on exit, with daemon startup crash recovery marking orphaned `'running'` rows `'failed'`.
   - Replace honor-system depth/parent env variables with a capability-based **Nesting Lease** (`ActiveLeaseRegistry` storing only SHA-256 token hashes in memory, never in SQLite or logs) governed by a structured `NestingDecision` discriminated union: issued solely to `role_type === 'orchestrator'` on `route === 'durable'` with `depth + 1 < 5`, revoked in `finally` with parent `AbortController` cascade to active children, bounded by `maxNestedRunsPerTask = 32` per root task tree, and restricted to nesting-safe MCP tools (`delegate_role`, `dag_execute`, `task_list`, `task_inspect`, `memory_query`, `memory_write`) while ignoring caller-supplied `depth` or `parent_run_id`. Non-nesting workers receive no lease, have `AGENT_HUB_TOKEN` removed from child env, and receive empty MCP configs where the CLI supports it (`claude --strict-mcp-config`).
   - *Localhost trust boundary caveat*: full out-of-process containment preventing arbitrary local third-party CLIs from reaching `127.0.0.1:3000/mcp` unauthenticated requires setting `AGENT_HUB_TOKEN` or enabling OS network sandboxing (`deny-all`).
   - Enforce `read_only: true` **Role Profiles** in two layers: reject/deny sandbox writes and patch-approval worktree generation pre-run, and diff `git status --porcelain` before and after execution on git repositories, failing closed (`read_only_invariance_violation` with exact dirty paths and a `read_only.violation` event) without destructive `git reset`.
   - Cover dispatch validation, nesting lease states/fan-out/expiry, read-only invariance, cross-family collisions, and PoLL round termination with deterministic property-based test matrices.
3. **Cross-family `independent_review` and PoLL `blind_eval` jury (replacing identity-leaking `council`).**
   - Replace identity-leaking `### Pohled #N (${o.by})` council formatting with structured `independent_review` (`reviewer`/`challenger`: `capable` model with `family !== author.family` on multi-family runtimes or distinct `model`/`tier` on single-family runtimes, plus explicit post-fallback collision re-dispatch) and **PoLL Jury** `blind_eval` (`juror`: 3 to 4 `cheap` or `standard` disjoint-family models via `prepareBlindEvalEnvelope()`, `review_rounds` row in `in_progress`, strict Zod-validated JSON juror votes with fenced-JSON fallback, capped at 2 fresh rounds, escalating `EscalationPayload` with `unresolved_disagreement` when blockers lack consensus or no majority winner emerges after round 2), throttled per vendor by `tosCompliance.ts` FIFO queues.
4. **High-risk triggers, anti-parallelism stop rules, and deterministic `lane-check`.**
   - Port `lane-check` (`plan`, `audit`, `hook-check`, and `stop-check` logic from `~/.agents/tools/lane-check.ts`) into pure Node.js + `picomatch` (`src/core/laneCheck.ts`, zero Bun dependency) and wire it into `dag.ts`, `sandbox.ts`, `policies.ts`, `taskService.ts`, and `mcpServer.ts`.
   - Classify DAG write nodes authoritatively as `node.isolate === true || (roleCfg?.readOnly !== true && roleCfg?.routing?.ownership !== 'review_only')`, automatically enforcing `readOnly: true` **Working-Tree Invariance** on non-isolated `review_only` nodes in a wave.
   - Pre-spawn `plan`: run per parallel wave before spawning any worker, requiring `isolate: true` and non-empty valid `owns` (rejecting `!` negations, `..` traversal, and absolute paths) on every write node when `>= 2` write nodes run concurrently; reject overlapping write globs, shared lockfiles/manifests at both root and nested paths (`**/<manifest>`), same-wave `dependsOn` edges, and parallel write splitting for `bugfix` or `sequential_plan` tasks, while capping root lockfile/manifest ownership to at most one write node across the whole DAG.
   - Immutable `WorkspaceHandle.baseCommit` and post-lane `audit`: pin the 40-char `baseCommit` on `prepareWorkspace()`, audit lanes via null-delimited `-z` git commands (`git diff --no-renames --name-only -z <baseCommit>` and `ls-files --others --exclude-standard -z`) plus `realpathSync` containment inside `workDir` (catching sneaky commits and escaping symlinks) and virtual `changedFiles` checks, validate diff headers/symlink modes (`120000`)/`allowedOwns` inside `applyWorkspacePatch()`, emit `lane.audit_violation`, and fail closed with `EscalationPayload(reason: 'lane_ownership_violation')`.
   - Authoritative `evaluateStopCheck`: replace ambient `VERIFIER_PASSED=1` with SQLite `HubStore` lookup verifying either a passing `gateReport` or a fresh passing `verifier` `WorkerRun` (`createdAt >= latestWriteRun.createdAt`) on medium+ diffs (`> 1` file or `>= 30` lines), exempting read-only roles.
   - Deterministic `high_risk_triggers` and Pattern 5 auto-escalation: evaluate pre-dispatch and post-diff triggers (`security_sensitive`, `public_contract`, `migration`, `architectural`, `broad_scope`, `unresolved_disagreement`, `> 300` changed lines, `> 5` modified files, UI/CLI changes) without auto-escalating on prompt-only keywords alone; fix `policy-auth-security` to route writes to `implementer` (`isolate: true, requireApproval: true, runGate: true`) instead of `readOnly` `reviewer`; automatically run non-reentrant cross-family `independent_review` on high-risk write diffs and fail closed to `input-required` + `EscalationPayload(reason: 'high_risk_gate')` if Pattern 5 blocks or is unavailable.
   - Hardened `best_of_n` (`Pattern 3`): implement `src/core/bestOfN.ts` and root MCP tool `best_of_n` (`validateBestOfNConfig` requiring valid `sh -n -c` `--eval` and `2 <= n <= 5` or `<= 20` with `allowLarge`, ReDoS-bounded `metricRegex`, fail-closed `eval_sandbox_unavailable` when no OS sandbox exists unless `AGENT_HUB_ALLOW_UNSANDBOXED_EVAL=1`, secret-stripped `evalTimeoutMs`-bounded sandbox execution, per-candidate FinOps budget check, cleanup of `N - 1` losers, and `review_patch` `patch_approval` staging by default).

## Decision 4: Canonical `AGENTS.md` and `.agents/` instruction sync

`src/core/sync.ts` previously generated `AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, and `.opencode/instructions.md` symmetrically from SQLite `memories`, overwriting existing files and ignoring `.agents/`. That behavior is inverted:

1. **Primary canonical sources.** Treat repository `AGENTS.md` (unmanaged prose, bounded at 64 KB) and `.agents/` (`.agents/README.md`, bounded `.agents/rules/**/*.md` up to depth 4 and 4 KB/file / 24 KB total, frontmatter-only `.agents/skills/*/SKILL.md` catalog, and repo-local validated `.agents/orchestration.local.{yaml,json}` summary excluding `~/.agents/` and `.agents/mcp_config.json`) as the authoritative inputs alongside pinned SQLite memories and Phase 1–4 `RoleProfile` metadata.
2. **Code-fence-aware non-destructive managed blocks.** Apply a uniform CommonMark code-fence-aware managed-block engine (`<!-- agent-hub:managed:start -->` ... `<!-- agent-hub:managed:end -->`) across `agents-md`, `copilot-md`, and `opencode-md`. Replace only inside valid markers (preserving surrounding prose and EOL), append at EOF when unfenced, neutralize embedded markers inside projected bodies, apply `redactSecrets()` before write, enforce `realpathSync` confinement on both reads and target writes, and fail closed atomically on malformed/duplicate markers or symlink write targets.
3. **Complete removal of `claude-md` primary generation.** Derive secondary **Harness Projections** (`.github/copilot-instructions.md`, `.opencode/instructions.md`) from canonical `AGENTS.md`, `.agents/`, and hub state. Remove `claude-md` (`CLAUDE.md`) from `InstructionTarget` generation targets so `AGENTS.md` remains the single cross-harness standard without touching pre-existing files on disk, while hardening `applyHarnessSync()` to fail closed on malformed existing JSON configs (such as `.agents/mcp_config.json`).

## Phased rollout and parity exit gate

Rollout proceeds through six dependency-linked implementation phases tracked as GitHub Issues in `espoem/agent-hub`:

1. **Phase 1: Clean domain cutover, refreshed catalog, Context Verifier, and effort resolver.** Separate `backends` and `roleProfiles`, drop `coder`/`council`/`pi-agent`/`github-copilot`, remove legacy 2024–2025 models, add `yaml` and refreshed `2026-12-04` multi-harness catalog (`antigravity` + `claude-code` primary), build the two-layer **Context Verifier** (`RuntimeCatalogProvider`), and implement 7-step `resolveModelAndEffort()` with floor clamping (`clamped: 'up-to-min'`) and fail-closed **Fallback Chain**.
2. **Phase 2: Isolated coordinator context and firewall.** `worker_runs`, `provenance_ledger`, and `review_rounds` SQLite tables; `buildContextEnvelope()`; `CompactResultEnvelope` and `EscalationPayload` root boundary; `task_inspect` tool.
3. **Phase 3: Runner and blind review wiring.** Model and effort injection in `runner.ts`, `orchestrator`-only nesting up to `max_depth: 5`, `read_only` diff-invariance enforcement, cross-family `reviewer` plus PoLL `blind_eval` `juror` panel, and post-fallback collision guard.
4. **Phase 4: Governance and deterministic lane-check.** Native `src/core/laneCheck.ts` wired into `dag.ts` and `sandbox.ts`, anti-parallelism stop rules (`bugfix`/`sequential_plan`, Best-of-N `--eval`), and `high_risk_triggers` auto-escalation.
5. **Phase 5: Canonical `AGENTS.md` and `.agents/` sync.** Update `src/core/sync.ts` to read `AGENTS.md` and `.agents/`, use fenced managed blocks, and omit `CLAUDE.md` from primary generation.
6. **Phase 6: Parity verification and skill retirement gate.** End-to-end parity suite against `orchestrating/schema.json` and `defaults.yaml`, MCP/HTTP/UI parity verification, and dual-run validation.

### Retirement gate for `~/.gemini/config/skills/orchestrating/`

`~/.gemini/config/skills/orchestrating/` remains active until the **Parity Exit Gate** passes (`npm run lint`, `npm test`, `npm run build`) and human-supervised **Dual-Run Shadow Verification** succeeds per [`docs/ORCHESTRATING_CUTOVER.md`](../ORCHESTRATING_CUTOVER.md):

1. The refreshed **Model Catalog**, `roleProfiles` (`14` `role_types` across `15` profiles), canonical **Runtime** IDs, two-layer **Context Verifier**, fail-closed **Fallback Chain**, 7-step `effort` resolution and floor clamping, `max_depth: 5`, and `6` `high_risk_triggers` pass deterministic forward-only parity tests in `agent-hub`, with zero legacy models or aliases remaining.
2. Automated tests verify zero provenance leakage (`model`, `family`, `git log`, author identity) across `independent_review` and `blind_eval` **Context Envelopes**, plus post-fallback author-collision re-dispatch and disjoint-family **PoLL Jury** evaluation.
3. Root MCP, HTTP REST, A2A, and ACP responses (`delegate_role`, `dag_execute`, `best_of_n`, `POST /api/tasks/dispatch`, `POST /api/dag/run`, `POST /api/best-of-n`) enforce **Transport Parity** by returning **Compact Result Envelopes** or **Escalation Payloads** without raw worker transcripts, while SQLite stores full transcripts, **Provenance Ledger** rows, and **Review Rounds** inspectable via `task_inspect` and the Web/MCP App UI (`hub_app_state`).
4. `dag_execute` and `POST /api/dag/run` enforce `lane-check` `plan` and `audit`, anti-parallelism stop rules on `bugfix` and `sequential_plan` scopes, and `high_risk_triggers` escalation.
5. `sync_instructions` and `/api/sync/instructions` use **Canonical Instruction Sources** (`AGENTS.md` and `.agents/`) with fenced **Managed Blocks** without generating `CLAUDE.md`.
6. Human-executed **Dual-Run Shadow Verification** across at least two live cross-harness tasks (Pattern 1 builder-plus-verifier and Pattern 2/5 parallel high-risk change) passes the checklist in [`docs/ORCHESTRATING_CUTOVER.md`](../ORCHESTRATING_CUTOVER.md).

## Consequences

- **Positive.** Prompt-only rules (`effort` clamping, `independent_review` sanitization, `lane-check`, `max_depth: 5`, `read_only` invariance) become enforceable runtime invariants; human root sessions stay clean and token-efficient; all harnesses share one audited SQLite coordinator state.
- **Negative and trade-offs.** Increases SQLite storage surface (`worker_runs`, `provenance_ledger`, `review_rounds`) and requires retention and compaction rules; adding 14 roles and runtime effort maps expands configuration surface in `config/agents.json` and `src/core/types.ts`, mitigated by `orchestrating/schema.json`-compatible defaults and Zod validation.
