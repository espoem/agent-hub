export interface ArchitectureDiagramDoc {
	id: string;
	number: string;
	title: string;
	subtitle: string;
	description: string;
	mermaid: string;
	keyTakeaways: string[];
}

export interface RunbookIncident {
	id: string;
	severity: 'P1' | 'P2' | 'P3';
	title: string;
	symptoms: string[];
	diagnostics: string[];
	remediation: string[];
	prevention: string;
}

export interface RunbookSection {
	id: string;
	title: string;
	summary: string;
	commands: Array<{ label: string; command: string; note: string }>;
}

export interface UserGuideChapter {
	id: string;
	number: string;
	title: string;
	summary: string;
	steps: Array<{ heading: string; detail: string; command?: string }>;
	tips: string[];
}

export interface HubDocumentationBundle {
	generatedForVersion: string;
	markdownFiles: Array<{ path: string; title: string; description: string }>;
	architectureDiagrams: ArchitectureDiagramDoc[];
	architecturePrinciples: Array<{ title: string; detail: string }>;
	runbookChecks: RunbookSection[];
	runbookIncidents: RunbookIncident[];
	userGuideChapters: UserGuideChapter[];
}

export const ARCHITECTURE_DIAGRAMS: ArchitectureDiagramDoc[] = [
	{
		id: 'system-context',
		number: '01',
		title: 'Agent Hub System Architecture & Layers',
		subtitle: 'Clients, transport protocols, orchestration core, sandboxes, and SQLite WAL',
		description:
			'Overview of all entry points (AI harnesses, Web UI, MCP App widget), transport protocols, src/core modules, and isolation backends.',
		mermaid: `flowchart TB
  subgraph Clients["Client Harnesses & Interfaces"]
    CC["Claude Code"]
    AGY["Google Antigravity (+ MCP Apps)"]
    OC["OpenCode"]
    PI["Pi Agent"]
    COP["GitHub Copilot / VS Code"]
    ZED["Zed (ACP stdio)"]
    WEB["SolidJS 2.x Web UI"]
  end

  subgraph Transports["Transport Layer (server.ts + src/transports)"]
    MCP["MCP Streamable HTTP (/mcp) & stdio"]
    A2A["A2A HTTP + SSE (/a2a, /.well-known/agent-card.json)"]
    ACP["ACP JSON-RPC stdio"]
    REST["REST API + Live SSE (/api/*)"]
  end

  subgraph Core["Orchestration Core (src/core)"]
    TS["taskService + Routing Policy DSL + Context Firewall"]
    MOD["Model Catalog + 15 Role Profiles + Context Verifier"]
    TOS["ToS Compliance Guard + Nesting Lease"]
    RUN["Runner + EWMA + Circuit Breaker + Warm Pool"]
    DAG["DAG Orchestrator + Lane Ownership + Best-of-N"]
    FED["A2A Federation (HTTPS + authEnvVar)"]
    MEM["Memory (FTS5 + Vector + TTL + Handoff + .ahub)"]
    FIN["FinOps Budgets + Scout Cache + OTLP"]
    SEC["DLP Guard + SHA-256 Hash-Chain + Patch Gate"]
    SCH["Cron / Git Hook Scheduler + Sync + Plugin SDK"]
  end

  subgraph Isolation["Isolation & Sandbox (src/core/sandbox.ts)"]
    WT["Git Worktree (Isolated Branches)"]
    SB["Sandbox: srt · microsandbox · docker · podman · bwrap · seatbelt"]
  end

  subgraph Storage["Persistence (Node.js 26 node:sqlite)"]
    DB[("SQLite WAL (data/agent-hub.sqlite)")]
    CFG[("config/agents.json + plugins/")]
  end

  CC & AGY & OC & PI & COP --> MCP
  AGY -.->|"ext-apps widget"| REST
  ZED --> ACP
  WEB --> REST
  Clients -.->|"remote hubs"| A2A

  MCP & A2A & ACP & REST --> TS
  TS --> MOD --> TOS --> RUN
  TS --> DAG --> RUN
  TS --> FED
  RUN --> MEM & FIN & SEC
  SCH --> RUN
  RUN --> WT --> SB
  Core --> DB
  Core --> CFG`,
		keyTakeaways: [
			'A single local singleton daemon (daemon.lock with 0600 permissions, Node.js >= 26 + Express 5 + SQLite WAL) serves the Web UI, MCP, MCP Apps, and A2A; --mcp and --acp act as thin bridge clients over the same FIFO queue.',
			'All /api/* routes (except /api/health), /mcp, and /a2a are protected by an optional Bearer token (AGENT_HUB_TOKEN); the local server binds to 127.0.0.1 by default and validates inputs with Zod.',
			'DLP secret redaction and the cryptographic SHA-256 hash chain are applied centrally on writes to memory and the unified event log.',
			'The local HTTP perimeter rejects unlisted Host and Origin headers with 403 before body parsing/store access; opaque Origin:null is limited to GET/HEAD of public MCP App assets, exact-match CORS is allowlist-only, MCP tools are pinned by a full-definition SHA-256 lockfile, and Nesting Lease tokens are Ed25519-signed with domain separation.',
		],
	},
	{
		id: 'task-lifecycle-sequence',
		number: '02',
		title: 'Task Execution, Fallback & Human Approval Sequence',
		subtitle: 'From dispatch through selective hunk application and audit trail',
		description:
			'End-to-end flow of a single task from Routing Policy DSL, two-layer Context Verifier, and ToS checks through Scout cache, predictive 85% pre-handoff, git worktree + sandbox isolation, High-Risk Triggers, Test & Lint Gate, and Compact Result Envelopes.',
		mermaid: `sequenceDiagram
  autonumber
  participant U as User / Harness
  participant API as REST / MCP / A2A / ACP
  participant POL as Routing Policy & ToS Guard
  participant RUN as Runner (EWMA + Breaker)
  participant SB as Git Worktree + Sandbox
  participant GATE as Test & Lint Gate
  participant DB as SQLite WAL + Hash-Chain

  U->>API: dispatch(role, prompt, contextId, targetFiles)
  API->>POL: Evaluate DSL rules + ToS Compliance
  alt ToS violation (e.g. cron/fanout on consumer subscription)
    POL-->>API: Block + reason (tos_blocked)
    API-->>U: 400 / safe rejection without CLI spawn
  else Allowed
    POL->>RUN: Effective Role Profile, isolation, Context Envelope
    RUN->>DB: Check Scout Cache, FinOps budget & quotas (>= 85% pre-handoff)
    RUN->>DB: Load shared memory (FTS5 + hybrid) and handoff capsule
    RUN->>SB: Create isolated worktree + wrap command (srt / msb / container)
    SB-->>RUN: Agent output + unified diff (on 429 -> breaker OPEN + fallback next agent)
    opt Isolated write (role implementer / isolate=true)
      RUN->>GATE: Run test & lint on worktree + detect worktree conflicts + High-Risk Triggers
      GATE-->>RUN: VerificationGateReport + EscalationPayload (patch_approval / high_risk_gate)
      RUN->>DB: Persist input-required task + worker_runs + provenance_ledger in Coordinator Context
      API-->>U: Compact Result Envelope + Escalation Payload (Web UI or MCP App widget)
      U->>API: review_patch (approve / revise / reject, selectedHunks)
      API->>DB: Apply approved hunks + cleanup worktree + SHA-256 audit
    end
    API-->>U: Compact Result Envelope + task_inspect drill-down + OTLP traceId
  end`,
		keyTakeaways: [
			'Worker transcripts and Provenance Ledger rows stay inside SQLite v3 Coordinator Context; Root Sessions receive only Compact Result Envelopes or Escalation Payloads.',
			'Primary agent failures (non-zero exit code / 429 / timeout) open the circuit breaker and fall back across verified candidates in the Fallback Chain before failing closed.',
			'All write edits in the implementer role pass through the Test & Lint Gate, High-Risk Triggers, and explicit human approval of the full diff or selected hunks.',
		],
	},
	{
		id: 'state-machines',
		number: '03',
		title: 'Task & Circuit Breaker State Machines',
		subtitle: 'Explicit states without hidden transitions',
		description:
			'Every task and every agent circuit breaker has a well-defined finite state machine persisted in SQLite WAL — process restarts recover state deterministically.',
		mermaid: `stateDiagram-v2
  state "Task Lifecycle (TaskRecord)" as TaskSM {
    [*] --> queued
    queued --> running : Runner starts
    running --> completed : Read-only / no approval required
    running --> input_required : Isolated diff ready (post-Gate)
    running --> failed : All agents in chain failed
    input_required --> completed : Approved (all / selected hunks)
    input_required --> running : Revision requested with feedback
    input_required --> rejected : Rejected + worktree cleanup
    completed --> [*]
    rejected --> [*]
    failed --> [*]
  }

  state "Agent Circuit Breaker" as BreakerSM {
    [*] --> CLOSED
    CLOSED --> OPEN : failures >= failureThreshold (or 429/quota)
    OPEN --> HALF_OPEN : Exponential cooldown elapsed
    HALF_OPEN --> CLOSED : Successful request or Active Health Probe
    HALF_OPEN --> OPEN : Another failure (2x cooldown up to maxCooldownMs)
  }`,
		keyTakeaways: [
			'There are no undocumented in-memory states — the SQLite tasks and breakers tables are the single source of truth.',
			'The active health probe (/api/health-probe) safely recovers HALF_OPEN breakers without waiting for a live user request.',
		],
	},
	{
		id: 'sandbox-architecture',
		number: '04',
		title: 'Configurable Sandbox (srt, Microsandbox, Containers, OS)',
		subtitle: 'Dynamic backend selection, network quarantine, and deterministic cleanup',
		description:
			'Decision flow when wrapping an agent CLI command. Supports Anthropic Sandbox Runtime (srt), hardware microVM Microsandbox (msb), rootless Docker/Podman, Linux Bubblewrap, and macOS Seatbelt.',
		mermaid: `flowchart LR
  REQ["Agent command + workDir + NetworkPolicy"] --> CFG["Load SandboxRuntimeConfig from SQLite"]
  CFG --> MODE{"defaultMode / override"}
  MODE -->|"auto"| PROBE["probeSandboxBackends() by autoPreference"]
  MODE -->|"srt"| SRT
  MODE -->|"microsandbox"| MSB
  MODE -->|"docker / podman"| CTR
  MODE -->|"bwrap"| BWRAP
  MODE -->|"seatbelt"| SBX
  MODE -->|"none"| NONE["Direct spawn without sandbox (shell: false)"]

  PROBE -->|"1. available"| SRT["Anthropic srt"]
  PROBE -->|"2. available"| MSB["Microsandbox (msb)"]
  PROBE -->|"3. available"| BWRAP["Linux bwrap"]
  PROBE -->|"4. available"| SBX["macOS sandbox-exec"]
  PROBE -->|"5./6. available"| CTR["Docker / Podman"]

  SRT --> SRT_OUT["Temp srt-settings.json (allow/deny domains, denyRead ~/.ssh/.env) + cleanup() on exit"]
  MSB --> MSB_OUT["msb run --image --cpus --memory --volume workDir:/workspace + Sandboxfile YAML preview"]
  CTR --> CTR_OUT["--rm --cap-drop=ALL --read-only --security-opt no-new-privileges --network=none|bridge"]`,
		keyTakeaways: [
			'Every backend validates binary paths, image names, and domains with strict Zod/regex rules and spawns processes without a shell (shell: false).',
			'Temporary srt-settings.json files are created with 0600 permissions and deterministically deleted in runner.ts on process exit or spawn error.',
		],
	},
	{
		id: 'dag-federation',
		number: '05',
		title: 'Hierarchical DAG Orchestrator & A2A Multi-Hub Federation',
		subtitle: 'Parallel waves with rollback + secure delegation to remote workers',
		description:
			'Decomposes complex objectives into topologically sorted waves (Kahn algorithm), validates disjoint Lane Ownership and anti-parallelism stop rules, and optionally delegates selected roles over A2A with local fallback.',
		mermaid: `flowchart TB
  OBJ["Complex Objective (DAG Objective)"] --> KAHN["validateAndPlanDag(): Kahn Planner + Lane Ownership + Anti-Parallelism Stop Rules"]
  KAHN -->|"Cycle / overlap / bugfix fan-out"| ERR["Reject 400 before execution"]
  KAHN -->|"Valid DAG"| W0["Wave 0: Planner (architect / scout)"]
  W0 --> W1

  subgraph W1["Wave 1: Disjoint Write Lanes (ToS-safe + Lane Ownership)"]
    N1["Node A (owns src/core/**)"]
    N2["Node B (owns src/ui/**)"]
  end

  W1 -->|"Failure + abortOnFailure=true"| RB["Rollback: cleanup all wave worktrees + status=rolled-back"]
  W1 -->|"Post-lane audit + High-Risk Triggers"| W2["Wave 2: Verifier / PoLL Jury -> Compact Result Envelope or high_risk_gate"]

  N1 -.->|"Optional A2A federation"| FED{"assertSafeFederationUrlResolved() HTTPS + private/reserved block + pinned IP"}
  FED -->|"Bearer from process.env[authEnvVar]"| REM["Remote Agent Hub (/a2a message/send)"]
  REM -->|"Timeout / error"| LOC["Automatic local fallback (local runner)"]`,
		keyTakeaways: [
			'Pre-spawn lane-check validates pairwise disjoint Lane Ownership globs, rejects overlapping writes, and enforces anti-parallelism stop rules on bugfix and sequential_plan scopes.',
			'Post-lane diff audits compare against immutable base commits, trigger High-Risk Trigger Pattern 5 PoLL Jury review when needed, and A2A federation reads tokens only from server env vars.',
		],
	},
	{
		id: 'data-model',
		number: '06',
		title: 'SQLite WAL Data Model (data/agent-hub.sqlite, user_version = 5)',
		subtitle:
			'Persistence for Coordinator Context, cryptographic event log, FTS5 memory, DAG, and federation',
		description:
			'Relational schema managed by Node.js 26 built-in node:sqlite in WAL (Write-Ahead Logging) mode (user_version = 5) for concurrent reads from Web UI, MCP, A2A, and CLI.',
		mermaid: `erDiagram
  TASKS {
    text id PK
    text context_id
    text role
    text handled_by
    text state
    text diff_text
    text pending_json
    text created_at
  }
  WORKER_RUNS {
    text id PK
    text task_id
    text dag_run_id
    text parent_run_id
    text context_id
    text role
    text agent_id
    text route
    text context_mode
    integer depth
    integer hop
    text status
    integer exit_code
    integer duration_ms
  }
  PROVENANCE_LEDGER {
    text id PK
    text worker_run_id
    text task_id
    text dag_run_id
    text artifact_ref
    text model
    text family
    text tier
    text effort
    text runtime
    text harness
    integer hop
  }
  REVIEW_ROUNDS {
    text id PK
    text task_id
    text dag_run_id
    integer round_index
    text pattern
    text status
    integer unresolved_disagreement
    text created_at
  }
  RUNTIME_CATALOG_CACHE {
    text runtime_id PK
    text models_json
    text entries_json
    text fetched_at
    integer ttl_ms
    text source
  }
  EVENTS {
    integer seq PK
    text id
    text trace_id
    text context_id
    text harness
    text event_type
    text prev_hash
    text entry_hash
    integer redacted_count
  }
  MEMORIES {
    text id PK
    text scope
    text kind
    text context_id
    text title
    text content
    integer pinned
    integer stale
    integer ttl_seconds
  }
  HANDOFFS {
    text id PK
    text context_id
    text from_harness
    text to_harness
    text summary
    text created_at
  }
  CHECKPOINTS {
    text id PK
    text context_id
    integer event_seq
    text memory_ids_json
    text git_head
  }
  BREAKERS {
    text key PK
    integer failures
    integer trips
    integer open_until
  }
  DAG_RUNS {
    text id PK
    text context_id
    text objective
    text status
    text plan_json
    text results_json
  }
  FEDERATION_PEERS {
    text id PK
    text name
    text url
    text auth_mode
    text auth_env_var
    text last_status
  }
  SANDBOX_CONFIG {
    text id PK
    text config_json
    text updated_at
  }
  GUARD_EVENTS {
    text id PK
    integer ts
    text harness
    text ring
    text check_id
    text outcome
    real latency_ms
    text summary
    text session_id
    text repo
    text error_sig
    integer schema_v
    text source_file
    integer ingested_at
  }
  GUARD_LEDGER_CURSORS {
    text file PK
    text identity
    integer offset
    integer size
    integer invalid_lines
    integer unsupported_lines
    integer resets
    integer updated_at
  }

  TASKS ||--o{ EVENTS : "emits events (trace_id)"
  TASKS ||--o{ WORKER_RUNS : "records runs"
  TASKS ||--o{ REVIEW_ROUNDS : "tracks blind reviews"
  WORKER_RUNS ||--o{ PROVENANCE_LEDGER : "logs provenance hops"
  DAG_RUNS ||--o{ WORKER_RUNS : "spawns lane runs"
  MEMORIES ||--o{ HANDOFFS : "compacts into capsule"
  EVENTS ||--o{ CHECKPOINTS : "anchors cursor (event_seq)"
  DAG_RUNS ||--o{ EVENTS : "logs waves and rollback"
  FEDERATION_PEERS ||--o{ EVENTS : "logs probes and delegation"
  GUARD_LEDGER_CURSORS ||..o{ GUARD_EVENTS : "positions ingest of (source_file)"`,
		keyTakeaways: [
			'The events table forms a chained SHA-256 audit log (prev_hash -> entry_hash) whose integrity is verified by /api/events/verify-chain.',
			'The memories_fts virtual table (SQLite FTS5) combines BM25 full-text search with lightweight vector cosine similarity without an external database.',
		],
	},
];

export const ARCHITECTURE_PRINCIPLES: Array<{ title: string; detail: string }> = [
	{
		title: 'Context Firewall & Zero-Implicit-State',
		detail:
			'Worker transcripts, Provenance Ledger rows, Review Rounds, tasks, breakers, quotas, policies, sandbox configuration, DAG runs, and federated peers live in SQLite v3 WAL behind a Context Firewall; Root Sessions receive only Compact Result Envelopes or Escalation Payloads.',
	},
	{
		title: 'Routing Policy Inside the Hub (ADR-0007)',
		detail:
			'Deterministic routing rules plus a fail-open classifier branch (local lexical first, optional model classifier under a 2.5s budget with breaker and 15-minute cache) resolve role, tier, closed-set Domain Label, orchestration pattern, Runtime, model, and effort per dispatch. Callers may pass tier/domain to delegate_role, delegate_agent, DAG nodes, HTTP dispatch, and coordinate; every Routing Decision is recorded as a routing.decision event in the Provenance Ledger. The TypeScript Model Catalog and role profiles are authoritative (config/agents.json carries operator backend overrides, validated fail-closed at startup).',
	},
	{
		title: 'ToS-Safe by Default',
		detail:
			'The default cross-harness-official-cli mode coordinates distinct unmodified official CLI binaries (including agy -p as a subagent per updated Clause 6) through a per-vendor FIFO queue (max 1 concurrent call per vendor), blocking raw model proxies, OAuth shims, and unattended cron without an API key.',
	},
	{
		title: 'Defense-in-Depth for Code Writes',
		detail:
			'Every implementer write combines an isolated git worktree, configurable sandbox (srt / Microsandbox / container / OS), Test & Lint Gate, conflict detection, and mandatory human approval.',
	},
	{
		title: 'Standard Open Protocols',
		detail:
			'The hub exposes modern MCP Streamable HTTP + MCP Apps (ext-apps), A2A HTTP+SSE with /.well-known/agent-card.json, Zed ACP over stdio, and OpenTelemetry OTLP/JSON export.',
	},
];

export const RUNBOOK_CHECKS: RunbookSection[] = [
	{
		id: 'startup',
		title: 'Startup, Build & Operational Checks',
		summary:
			'Standard commands for development and production operation on Node.js >= 26 (port 3000).',
		commands: [
			{
				label: 'Development server (port 3000)',
				command: 'npm run dev',
				note: 'Starts Express 5 + Vite middleware + CronScheduler and loads .env via native process.loadEnvFile.',
			},
			{
				label: 'Production build and singleton daemon (dist-server)',
				command: 'npm run build && node dist-server/cli.mjs --start',
				note: 'Compiles the UI into dist/ and backend into dist-server/ (no runtime tsx needed) and starts the single central daemon.',
			},
			{
				label: 'On-demand MCP auto-start (stdio-to-HTTP bridge)',
				command: 'AGENT_HUB_HOME=/path/to/agent-hub node dist-server/cli.mjs',
				note: 'Starts the singleton HTTP daemon on first MCP connect via ensureDaemonRunning and proxies JSON-RPC/SSE to /mcp. See docs/RUNBOOK.md for ~/.claude.json and optional macOS launchd setup.',
			},
			{
				label: 'Quality checks and unit tests',
				command: 'npm run lint && npm test',
				note: 'Verifies TypeScript (tsc --noEmit), linter/formatter checks, and the full node:test suite.',
			},
		],
	},
	{
		id: 'health',
		title: 'Quick Diagnostics & Health Probes',
		summary:
			'Verify singleton daemon liveness, binary availability, sandbox readiness, and audit log integrity.',
		commands: [
			{
				label: 'HTTP health check and singleton daemon status',
				command: 'curl -sS http://localhost:3000/api/health && node dist-server/cli.mjs --status',
				note: 'Returns ok: true, singleton PID, Node.js version, and MCP App URI.',
			},
			{
				label: 'Verify SHA-256 hash chain',
				command: 'npm run hub -- --verify-chain',
				note: 'Checks cryptographic continuity across every row in the events table.',
			},
			{
				label: 'Active probe of agents and warm daemons',
				command: 'npm run hub -- --health-probe',
				note: 'Checks CLI binaries and local LLMs (127.0.0.1:11434) and recovers HALF-OPEN breakers.',
			},
			{
				label: 'Export OTLP traces and stats summary',
				command: 'npm run hub -- --stats && npm run hub -- --export-otlp > traces.otlp.json',
				note: 'Quick telemetry snapshot and standard OpenTelemetry JSON for Grafana Tempo / Jaeger.',
			},
		],
	},
	{
		id: 'maintenance',
		title: 'Backups, Token Rotation & Maintenance',
		summary: 'Safe maintenance of the SQLite WAL database, encrypted memory backups, and secrets.',
		commands: [
			{
				label: 'Consistent online SQLite backup',
				command: 'sqlite3 data/agent-hub.sqlite ".backup data/backup-$(date +%F).sqlite"',
				note: 'Safely backs up the live WAL database without stopping the server.',
			},
			{
				label: 'Detect stale memories (TTL / git changes)',
				command: 'npm run hub -- --detect-stale',
				note: 'Flags memory entries bound to modified files or past TTL for revalidation.',
			},
			{
				label: 'Reset stuck circuit breakers',
				command: 'npm run hub -- --reset-breaker all',
				note: 'Manually closes open breakers after an external provider outage resolves.',
			},
		],
	},
];

export const RUNBOOK_INCIDENTS: RunbookIncident[] = [
	{
		id: 'INC-01',
		severity: 'P2',
		title: 'Open Circuit Breaker or 429 Rate-Limit Storm on Primary Harness',
		symptoms: [
			'Tasks skip the primary agent (e.g., claude-sub) and route to a fallback tier.',
			'Agents & Fallbacks displays OPEN state with a cooldown countdown or a pre-handoff alert >= 85%.',
		],
		diagnostics: [
			'Inspect /api/overview (agents[].breaker and agents[].quotaStatus) or run `npm run hub -- --stats`.',
			'hub_status lists quotaBands[] (GREEN / YELLOW / ORANGE / RED, UNKNOWN without usable quota data) and writes nothing; dispatch records band changes in the Unified Event Log as quota.band_changed.',
			'Check the Unified Event Log for the latest failure (429, Retry-After, timeout).',
			'A closed breaker can still list its last error: success decays the row (failures/trips reset) instead of deleting it (ADR-0005).',
		],
		remediation: [
			'Let automatic fallback handle traffic (e.g., antigravity / opencode-go / local-llm) — the handoff capsule preserves context.',
			'Once provider quota recovers, run `POST /api/health-probe` or `npm run hub -- --reset-breaker <agentId>`.',
		],
		prevention:
			'Keep preHandoffThreshold at 0.85 (and defaults.quotaBands at yellow 0.70, orange taken from preHandoffThreshold unless set, red 1.0, hysteresis 0.05 between GREEN, YELLOW and ORANGE; configuration loading fails closed on unknown keys, non-finite or unordered values, or a hysteresis wider than a band) and configure a local-llm fallback (Ollama) for offline continuity.',
	},
	{
		id: 'INC-02',
		severity: 'P2',
		title: 'Task Rejected by ToS Compliance Guard or Antigravity 403 (Clause 6 / FIFO)',
		symptoms: [
			'Task fails with a ToS guard error (unattended_cron_prohibited, unofficial_binary_or_proxy_prohibited, same_harness_fanout_prohibited, or dag_fanout_prohibited in strict-api-only mode).',
			'/api/tos/audit reports a violation for an unofficial binary/proxy for Antigravity, duplicate vendor agent, or warns about --agent (~4x quota burn).',
		],
		diagnostics: [
			'Call `GET /api/tos/audit` and `GET /api/queue`, or open the ToS & FIFO Queue panel in Harnesses & MCP App.',
			'Verify active mode (`cross-harness-official-cli` vs `strict-api-only`), unmodified `agy` binary, and absence of OAuth/proxy env vars.',
		],
		remediation: [
			'For user-initiated multi-harness independent_review, blind_eval, race, or DAG runs, keep `cross-harness-official-cli` mode (max 1 concurrent run per vendor via FIFO queue); for Antigravity prefer the default agent with `AGENTS.md` / `SKILL.md` instead of `--agent` and consider `useAiCredits: false`.',
			'On an Antigravity 403 lockout do not retry: per updated Clause 6, suspension is isolated to Antigravity/Gemini CLI (without affecting Gmail/Drive/Photos); inspect `myaccount.google.com/permissions` before appealing.',
			'For unattended cron and git hooks, use API keys or local tiers (`local-llm`, `openrouter-free`) rather than personal subscriptions.',
		],
		prevention:
			'After editing config/agents.json, run `npm test` and confirm zero critical ToS findings.',
	},
	{
		id: 'INC-03',
		severity: 'P1',
		title: 'Sandbox Backend Failure (srt / microsandbox / docker / bwrap Unavailable)',
		symptoms: [
			'Running the implementer role fails because the selected binary is missing or network access is blocked inside the sandbox.',
			'The sandbox probe reports the selected backend as unavailable.',
		],
		diagnostics: [
			'Open Agents & Fallbacks -> Sandbox Configurator and click Probe Backends (`POST /api/sandbox/probe`).',
			'Use Preview srt or Preview microsandbox (`POST /api/sandbox/preview`) to inspect generated srt-settings.json / Sandboxfile.',
		],
		remediation: [
			'Switch defaultMode to `auto` with an ordered `autoPreference` list so the hub selects an available backend safely.',
			'If an agent must fetch packages, add the specific domain to `srt.allowedDomains` (e.g., registry.npmjs.org) instead of disabling the sandbox.',
			'Go or Security-framework TLS clients (agy, copilot) reject srt’s MITM CA unless the backend sets `enableWeakerNetworkIsolation: true` (already set for both; ADR-0002 documents the trustd trade-off).',
		],
		prevention:
			'Verify `srt` (`@anthropic-ai/sandbox-runtime`) or `msb` (Microsandbox) installation in CI/production provisioning scripts.',
	},
	{
		id: 'INC-04',
		severity: 'P1',
		title: 'Broken SHA-256 Audit Hash-Chain or Unexpected DLP Detection',
		symptoms: [
			'The Unified Event Log banner or `npm run hub -- --verify-chain` reports `valid: false` and a specific `brokenAtSeq`.',
			'Sudden spike in `totalRedactedSecrets` in the DLP summary.',
		],
		diagnostics: [
			'Call `GET /api/events/verify-chain` to pinpoint the exact sequence number of the broken row.',
			'Audit permissions on `data/agent-hub.sqlite` and check for out-of-band modifications outside the server process.',
		],
		remediation: [
			'Immediately capture a forensic copy of `data/agent-hub.sqlite` (+ `-wal`, `-shm`).',
			'If a secret leaked in a prompt, rotate the affected credential at the provider right away (DLP masked it in SQLite, but it may appear in client input logs).',
		],
		prevention:
			'Set DB file permissions to 0600, enable `AGENT_HUB_TOKEN`, and back up SQLite outside the working directory regularly.',
	},
	{
		id: 'INC-05',
		severity: 'P2',
		title: 'Growing SQLite WAL File or Slow Database Writes',
		symptoms: [
			'`data/agent-hub.sqlite-wal` grows beyond tens of MB or `/api/overview` queries exceed 500 ms.',
		],
		diagnostics: [
			'Check file sizes in `data/` (`ls -lh data/`) and count processes holding open handles to the database.',
		],
		remediation: [
			'Ensure no duplicate CLI process is holding a long-lived open transaction.',
			'Run a controlled WAL checkpoint: `sqlite3 data/agent-hub.sqlite "PRAGMA wal_checkpoint(TRUNCATE);"` followed by `VACUUM;`.',
		],
		prevention:
			'Run memory maintenance (`--detect-stale`) regularly and clear old Scout cache entries (`DELETE /api/cache/scout`).',
	},
	{
		id: 'INC-06',
		severity: 'P2',
		title: 'Merge Conflicts or Orphaned Git Worktrees After a Failed DAG Wave',
		symptoms: [
			'The hunk inspector warns about overlapping modified files across multiple pending tasks.',
			'`git worktree list` shows stale temporary directories after a hard process kill (SIGKILL).',
		],
		diagnostics: [
			'Run `git worktree list` and inspect tasks in `input-required` state via `/api/overview`.',
		],
		remediation: [
			'Resolve conflicting hunks in the UI via selective approval or reject the older patch.',
			'Clean up orphaned worktrees left by a crash using `git worktree prune`.',
		],
		prevention:
			'Keep `abortOnFailure: true` enabled on DAG runs so wave failures clean up all temporary worktrees automatically.',
	},
	{
		id: 'INC-07',
		severity: 'P3',
		title: 'Unreachable Federated A2A Peer or Auth Failure (401 / Timeout)',
		symptoms: [
			'Peer probe (`POST /api/federation/peers/:id/probe`) reports `unreachable` or HTTP 401.',
			'Federated tasks fall back to local execution.',
		],
		diagnostics: [
			'Verify the remote hub serves `/.well-known/agent-card.json` and the server environment variable named in `authEnvVar` is set.',
			'Confirm the peer URL uses HTTPS (plain HTTP is intentionally blocked outside localhost/127.0.0.1).',
		],
		remediation: [
			'Add the missing environment variable to `.env` (e.g., `REMOTE_HUB_TOKEN=...`), restart the server, and re-run the A2A probe.',
			'Keep `fallbackToLocal: true` enabled during the outage so tasks seamlessly execute locally.',
		],
		prevention:
			'Probe peer health routinely before distributed runs and rotate shared tokens on a scheduled window.',
	},
	{
		id: 'INC-08',
		severity: 'P3',
		title: 'Exceeded FinOps Budget or Stuck Warm Daemon (opencode serve)',
		symptoms: [
			'FinOps panel reports a hard cap hit and switches to free/local tier, or `opencode` returns a connection error on 127.0.0.1:4096.',
		],
		diagnostics: [
			'Inspect FinOps budgets (`GET /api/finops/budgets`) and `warmPool` status in `/api/overview`.',
		],
		remediation: [
			'To raise a limit temporarily, adjust the daily/weekly cap in Agents & Fallbacks -> FinOps Budgets.',
			'A clean server restart (SIGINT/SIGTERM) drains in-flight requests for up to 3s, then closes remaining connections and exits 0, terminating stuck warm daemons; otherwise check port 4096 (`lsof -i :4096`).',
		],
		prevention:
			'Configure a conservative `softWarnRatio` (0.8) and keep `hardFallbackToFree` enabled so budgets never overrun unexpectedly.',
	},
];

export const USER_GUIDE_CHAPTERS: UserGuideChapter[] = [
	{
		id: 'quick-start',
		number: '01',
		title: '5-Minute Quick Start',
		summary: 'Install dependencies, launch the hub on port 3000, and dispatch your first task.',
		steps: [
			{
				heading: '1. Prepare the environment',
				detail:
					'Ensure Node.js >= 26, Bun, and git are installed. Optionally copy `.env.example` to `.env` and set `AGENT_HUB_TOKEN` (to protect mutation routes) or `OPENROUTER_API_KEY`.',
				command: 'cp .env.example .env && bun install',
			},
			{
				heading: '2. Start Agent Hub',
				detail:
					'Start the server — it automatically initializes the SQLite WAL database (`data/agent-hub.sqlite`) and opens the UI at http://localhost:3000.',
				command: 'npm run dev',
			},
			{
				heading: '3. Run your first task and test Context Firewall',
				detail:
					'In Overview & Dispatch, pick one of the 15 Role Profiles (e.g., `scout` for read-only exploration, `implementer` for isolated edits, `reviewer`/`juror` for blind PoLL Jury evaluation). Optionally set a Tier Override and Domain Label (ADR-0007) or leave Domain on Auto so the fail-open classifier branch infers it; the resolved Routing Decision is recorded in the events ledger. Root Sessions receive Compact Result Envelopes while SQLite v3 Coordinator Context keeps full transcripts and provenance for `task_inspect`.',
			},
		],
		tips: [
			'Without external CLI binaries installed, the hub safely falls back to the built-in `local-simulator`, so every workflow works out of the box. The `local-llm` backend (Ollama) stays defined in `config/agents.json` for opt-in use but is not part of the default role chains.',
			'Live events update automatically over SSE without manual page refreshes.',
		],
	},
	{
		id: 'harnesses-sync',
		number: '02',
		title: 'Connecting Harnesses & the MCP App Widget',
		summary:
			'Unified setup for Claude Code, Google Antigravity, OpenCode, Pi Agent, Copilot, and Zed.',
		steps: [
			{
				heading: '1. One-click CLI config sync (agent-hub-http only)',
				detail:
					'In Harnesses & MCP App, review the generated config preview and click Write selected, or run the CLI command. All MCP clients receive agent-hub-http exclusively (legacy agent-hub-stdio entries are removed automatically). The sync refuses to write when the hub runs from your home directory or one of its parents, so start it from a project folder.',
				command: 'npm run hub -- --sync-harnesses --write',
			},
			{
				heading: '2. Google Antigravity & interactive MCP App',
				detail:
					'Agent Hub registers the MCP App (`ui://agent-hub/diff-review`) via `@modelcontextprotocol/ext-apps`. Inside Google Antigravity, Claude Code, or compatible MCP clients, an interactive diff & approval widget renders directly in chat when an `implementer` task finishes.',
			},
			{
				heading: '3. Canonical project instructions (AGENTS.md / .agents/)',
				detail:
					'Read canonical `AGENTS.md` and `.agents/` plus pinned hub memory to update managed blocks in `AGENTS.md`, `.github/copilot-instructions.md`, and `.opencode/instructions.md` without overwriting human-authored rules.',
				command: 'npm run hub -- --sync-instructions --write',
			},
		],
		tips: [
			'The ToS Compliance Audit panel in Harnesses & MCP App continuously checks that your configuration complies with each provider subscription terms.',
		],
	},
	{
		id: 'sandbox-srt-microsandbox',
		number: '03',
		title: 'Configuring the Sandbox (srt, Microsandbox, Containers)',
		summary: 'Set isolation levels for spawned CLI agents and preview generated policy files.',
		steps: [
			{
				heading: '1. Choose default mode and `auto` preference order',
				detail:
					'Open Agents & Fallbacks -> Sandbox Configurator. Select `auto` (picks the first available backend in `autoPreference`) or pin a specific backend (`srt`, `microsandbox`, `docker`, `podman`, `bwrap`, `seatbelt`).',
			},
			{
				heading: '2. Configure Anthropic `srt` (network proxy + FS restrictions)',
				detail:
					'Specify allowed outbound domains (`allowedDomains`, e.g., `registry.npmjs.org`, `github.com`) and protected paths (`denyRead`: `~/.ssh`, `~/.aws`, `.env`). Click Preview srt to inspect the exact `srt-settings.json`.',
			},
			{
				heading: '3. Configure Microsandbox (`msb` microVM)',
				detail:
					'Select a container/VM image (e.g., `node:26-trixie-slim`), CPU count, and RAM limit in MB. Preview microsandbox shows the resulting `msb` command and equivalent `Sandboxfile` (YAML). Save changes to persist them in SQLite.',
			},
		],
		tips: [
			'For your own work in the terminal, start `safe-claude`, `safe-opencode`, `safe-pi`, `safe-copilot`, or `safe-agy`. The CLI runs in cplt or srt after a live test, and its session id is kept in `supervised-runs.jsonl`.',
			'Click Probe Backends to check PATH live and see exactly which sandbox backends are ready on your machine.',
		],
	},
	{
		id: 'safe-coding-review',
		number: '04',
		title: 'Safe Code Edits, Test & Lint Gate & Hunk Review',
		summary: 'Human-in-the-loop workflow that prevents broken or unintended changes.',
		steps: [
			{
				heading: '1. Run in an isolated git worktree',
				detail:
					'The `implementer` role always operates in a temporary git worktree branch separate from your working tree. Concurrent tasks cannot overwrite each other, and the hub automatically flags overlapping file edits.',
			},
			{
				heading: '2. Automated Test & Lint Gate',
				detail:
					'Before handing off for review, the hub runs verification against the worktree. Gate results and any conflict warnings appear directly on the pending approval card.',
			},
			{
				heading: '3. Selective hunk approval, revision, or rejection',
				detail:
					'Expand a pending patch, select only the specific hunks you want to keep, and click Approve. Alternatively enter feedback and click Request Revision, or discard the change cleanly.',
			},
		],
		tips: [
			'Routing Policy DSL lets you enforce automatic rules — for example, any edit under `auth/**` can automatically require a sandbox, verification gate, and human approval.',
		],
	},
	{
		id: 'dag-federation-memory',
		number: '05',
		title: 'DAG Orchestrator, A2A Federation & Portable Memory',
		summary:
			'Break large objectives into waves, delegate to remote machines, and transfer encrypted knowledge.',
		steps: [
			{
				heading: '1. Hierarchical DAG Orchestrator, Lane Ownership & Best-of-N',
				detail:
					'In Overview & Dispatch, declare disjoint `owns` globs on parallel write nodes (`lane-check` rejects overlaps and blocks `bugfix`/`sequential_plan` parallelism). High-Risk Triggers automatically enforce cross-family review and `high_risk_gate`. Use `best_of_n` / `POST /api/best-of-n` to score competitive sandboxed `--eval` worktrees and stage only the winner.',
			},
			{
				heading: '2. A2A Multi-Hub Federation',
				detail:
					'In Agents & Fallbacks, register a remote hub (HTTPS URL + Bearer token env-var name, e.g., `REMOTE_HUB_TOKEN`). Run Probe A2A to verify its Agent Card and test delegation with automatic local fallback.',
			},
			{
				heading: '3. Memory, Checkpoint & Replay, and encrypted `.ahub` bundle',
				detail:
					'In Memory & Handoff, search with hybrid FTS5 + vector retrieval, create immutable checkpoints for cross-harness handoffs, and transfer memory across workstations with AES-256-GCM encrypted `.ahub` exports.',
			},
		],
		tips: [
			'Never store raw secrets in memory when working across teams or machines — the built-in DLP filter redacts them automatically, but sensitive keys belong strictly in environment variables.',
		],
	},
];

export function buildHubDocumentationBundle(): HubDocumentationBundle {
	return {
		generatedForVersion: '2.0.0',
		markdownFiles: [
			{
				path: 'docs/ARCHITECTURE.md',
				title: 'Architecture Documentation (6 Mermaid Diagrams)',
				description:
					'Complete reference covering layers, transports, orchestration, sandboxing, DAG execution, A2A federation, and SQLite WAL schema.',
			},
			{
				path: 'docs/RUNBOOK.md',
				title: 'Operational SRE Runbook',
				description:
					'Deployment procedures, health probes, SQLite WAL backups, and 8 incident response playbooks.',
			},
			{
				path: 'docs/USER_GUIDE.md',
				title: 'User Guide',
				description:
					'Step-by-step guide to configuring harnesses, sandboxes (srt/Microsandbox), hunk review, DAG workflows, and the CLI.',
			},
			{
				path: 'docs/THINK_TANK_ROUND_2.md',
				title: 'Think Tank — Round 2 (30 Production Proposals)',
				description:
					'30 production engineering proposals evaluated by a 4-agent production review panel.',
			},
		],
		architectureDiagrams: ARCHITECTURE_DIAGRAMS,
		architecturePrinciples: ARCHITECTURE_PRINCIPLES,
		runbookChecks: RUNBOOK_CHECKS,
		runbookIncidents: RUNBOOK_INCIDENTS,
		userGuideChapters: USER_GUIDE_CHAPTERS,
	};
}
