# Agent Hub

Agent Hub coordinates work across multiple AI coding harnesses while keeping the human conversation compact and isolating worker execution and review state.

## Language

**Runtime**:
A provider environment or CLI platform that supplies models and execution adapters, identified canonically as `antigravity`, `claude-code`, `opencode`, `pi`, `copilot`, `amp`, `codex`, `openrouter`, `local-llm`, or `hub-simulator`.
_Avoid_: Harness alias, `pi-agent`, `github-copilot`

**Executor Backend**:
A concrete runnable adapter inside a **Runtime**, holding CLI flags, stream format, endpoint URL, warm daemon settings, and quota or cooldown limits.
_Avoid_: Agent, worker profile, role

**Unattended Run**:
A run that nobody watches. It works in a virtual machine of its own, and its work, session, and trace stay on the host.
_Avoid_: Background job, sandbox run

**Consent**:
The permission of the user that one CLI may work unattended with their account. Given and taken back only on the command line.
_Avoid_: Approval (that is for changes), login

**Role Profile**:
A logical cognitive assignment defining a `role_type`, capability flags, routing mode, ownership, read-only rules, and preferred models across multiple **Runtimes**.
_Avoid_: Agent, `coder`, `council`

**Model Catalog**:
The versioned registry of known models, families, tiers, supported **Runtimes**, effort bounds, and capabilities, extensible through user or project overrides.
_Avoid_: Hardcoded model list, legacy presets

**Context Verifier**:
The deterministic two-layer check that validates model metadata, fallback coverage, and live **Runtime** model availability before dispatch.
_Avoid_: Best-effort lookup, implicit string pass-through

**Fallback Chain**:
The ordered sequence of verified candidate models across a **Role Profile**, **Runtime** tier defaults, and healthy cross-runtime alternatives that terminates in an **Escalation Payload** when exhausted in production.
_Avoid_: Silent simulator fallback

**Domain Label**:
A closed-set classification of a task's subject (`security`, `ui`, `data-migration`, `backend-api`, `research-docs`, `testing`) supplied by the caller or inferred by the **Classifier Branch**, used only to bias **Role Profile** and tier selection inside a **Routing Decision**.
_Avoid_: Free-form topic string, repo name, role name

**Classifier Branch**:
The fail-open best-effort stage of a **Routing Decision** that fills in a missing **Domain Label** under a bounded time budget, circuit breaker, and result cache, falling back to **Role Profile** defaults on any failure.
_Avoid_: Blocking pre-dispatch gate, unbounded model call

**Quota Band**:
The coarse quota state of one backend: `GREEN` below `defaults.quotaBands.yellow` (0.70 by default), `YELLOW` from 0.70, `ORANGE` from `defaults.quotaBands.orange` (by default the clamped `preHandoffThreshold`, 0.85, so the band and the `quota.pre_handoff` event agree), `RED` while the quota is used up (from 1.0) or the circuit breaker is open, and `UNKNOWN` when the hub has no usable quota data for it (no quota configured, or a non-positive or non-finite count). A band steps up at once. ORANGE and YELLOW step down only below their lower bound minus `hysteresis` (0.05 by default); RED drops at once to the band utilization gives. Dispatch records each change once as a `quota.band_changed` event, the first assessment of a backend included; `hub_status` only reads. Bands are informational and never switch a model mid-task.
_Avoid_: Quota level, traffic light

**Routing Decision**:
The recorded outcome of resolving role, tier, **Runtime**, model, family, and effort for one dispatch, including the orchestration pattern chosen and the reason each input was accepted or overridden.
_Avoid_: Implicit dispatch, resolved plan guess

**Coordinator Context**:
The persistent isolated state inside Agent Hub holding full worker transcripts, artifact references, review rounds, and author provenance.
_Avoid_: Root history, chat log

**Root Session**:
The human-facing conversation acting as a thin control plane that submits intent and receives compact outcomes or **Escalation Payloads** without raw worker chatter.
_Avoid_: Worker thread, execution session

**Escalation Payload**:
A bounded prompt surfaced to the **Root Session** only when human judgment or recovery is required, such as patch approval, high-risk review, unresolved disagreement, quota stop, or an exhausted **Fallback Chain**.
_Avoid_: Raw error dump, log tail

**Compact Result Envelope**:
A distilled completion payload returned to the **Root Session** with verification status, touched file paths, and drill-down references, omitting raw diffs and worker logs.
_Avoid_: Raw worker output, full transcript reply, inline diff reply

**Context Envelope**:
The allowlist-projected input package delivered to a **Worker Run** under a chosen **Context Mode**, omitting parent history or provenance forbidden by that boundary.
_Avoid_: Raw prompt concatenation, full chat history dump

**Context Mode**:
The isolation profile governing which decisions, artifacts, verification evidence, or anonymized candidate payloads cross into a **Context Envelope**.
_Avoid_: Prompt mode, visibility preset

**Worker Run**:
A single bounded execution attempt inside the **Coordinator Context** recording one prompt, transcript, exit status, and set of artifacts.
_Avoid_: Task, root turn, chat thread

**Provenance Ledger**:
The internal audit record associating each **Worker Run** and artifact with its model, family, tier, effort, **Runtime**, and fallback trace inside the **Coordinator Context**.
_Avoid_: Handled-by banner, fallback log string

**Guard Ledger**:
The append-only daily JSONL files the guard hooks of every harness write outside the hub (default `~/.agents/state/ledger/`, override `AGENT_HUB_GUARD_LEDGER_DIR`), one redacted event per non-allow verdict or failed check. The hub reads it and never writes to it.
_Avoid_: Guard log, audit log, event log

**Guard Event**:
One validated **Guard Ledger** line copied into the hub's `guard_events` table, keyed by its ULID so repeated ingest never duplicates it.
_Avoid_: Block, hook event

**Review Round**:
One evaluation pass over artifacts or anonymized candidates inside the **Coordinator Context**, holding the candidate mapping, reviewer scores, evidence, and disagreement state.
_Avoid_: Council turn, review chat

**Nesting Lease**:
A time-bounded, revocable capability granted exclusively to a durable `orchestrator` **Worker Run** below the leaf depth limit, authorizing scoped child delegation within a bounded subtree budget.
_Avoid_: Self-reported depth header, ambient parent token

**Capability Token**:
The Ed25519-signed, domain-separated (`hub-cap:v1:`) wire token representing a **Nesting Lease** with subject, task/root IDs, depth, route, allowed tools, issued-at, and expiry claims.
_Avoid_: Raw opaque run token, unsigned depth header

**Local Perimeter**:
The deterministic HTTP boundary that admits only loopback, `APP_URL`, explicitly allowlisted `AGENT_HUB_ALLOWED_HOSTS`, and concrete bind-IP hosts plus exact-match browser origins before body parsing or store access; opaque `Origin: null` is limited to GET/HEAD of public MCP App static assets.
_Avoid_: Bearer-token-only localhost trust, DNS-rebinding-tolerant bind

**MCP Tool Lock**:
The checked-in SHA-256 manifest (`config/mcp-lock.json`, version 2) pinning each SDK-advertised MCP tool definition (`name`, `title`, `description`, draft-7 input/output schemas, annotations, execution, `_meta`) under the `hub-mcp-tool-lock:v2:` domain; enforced at `tools/list`/`tools/call` and eager server construction.
_Avoid_: Unreviewed live tool schema, runtime-only tool description trust

**Working-Tree Invariance**:
The post-execution guarantee that a read-only **Worker Run** leaves tracked and untracked repository files unchanged, failing closed with exact dirty paths if violated.
_Avoid_: Silent auto-revert, best-effort read-only prompt

**PoLL Jury**:
A panel of three to four cheap or standard **Worker Runs** from disjoint model families evaluating anonymized candidates in a `blind_eval` **Review Round** using structured votes over at most two fresh rounds.
_Avoid_: Legacy council, named multi-model summary

**Lane Ownership**:
The explicit set of relative write globs assigned to a concurrent write node in a DAG wave, validated for pairwise disjointness before spawn and audited against immutable base-commit diffs before integration.
_Avoid_: Informal file hint, post-hoc merge guess

**High-Risk Trigger**:
A deterministic pre-dispatch or post-diff risk condition (`security_sensitive`, `public_contract`, `migration`, `architectural`, `broad_scope`, `unresolved_disagreement`, `> 300` changed lines, `> 5` modified files, or UI/CLI changes) that automatically requires cross-family Pattern 5 review and fail-closed human escalation.
_Avoid_: Prompt-only warning, soft heuristic

**Best-of-N Run**:
A bounded multi-worktree execution (`2 <= N <= 5`, up to `20` with explicit `allowLarge`) gated by a deterministic `--eval` command that judges each candidate in its own virtual machine and stages only the winning patch for human approval.
_Avoid_: Unbounded parallel fan-out, unverified auto-apply

**Canonical Instruction Source**:
The repository-owned instructions and policies (`AGENTS.md` and `.agents/`) maintained by humans and agents as the single authoritative input for harness instructions.
_Avoid_: Generated-only `AGENTS.md`, SQLite-only rules

**Managed Block**:
A delimited region inside an instruction document updated idempotently by Agent Hub while preserving all human-authored sections outside its boundaries byte-for-byte.
_Avoid_: Full-file overwrite, un-fenced append

**Harness Projection**:
A non-destructive secondary instruction file derived from the **Canonical Instruction Source** and hub operational rules for tools that read harness-specific paths such as Copilot or OpenCode.
_Avoid_: Primary `CLAUDE.md` peer generation, manually drifted copies

**Context Firewall**:
The boundary between the **Root Session** and **Coordinator Context** that admits only compact envelopes and **Escalation Payloads** upward and allowlisted **Context Envelopes** downward.
_Avoid_: Shared flat log, unguarded prompt pass-through

**Transport Parity**:
Consistent enforcement of dispatch parameters, **Context Firewall** isolation, **Lane Ownership**, **High-Risk Triggers**, and **Compact Result Envelopes** across MCP, HTTP REST, A2A, ACP, and MCP App interfaces.
_Avoid_: Transport-specific bypass, partial schema support

**Dual-Run Shadow Verification**:
Running representative cross-harness tasks through Agent Hub alongside existing workflows to confirm behavioral equivalence before retiring an external skill.
_Avoid_: Single synthetic check, unverified cutover

**Parity Exit Gate**:
The combined set of automated invariants and **Dual-Run Shadow Verification** criteria required before retiring the standalone orchestrating skill.
_Avoid_: Informal readiness claim, skipped gate check
