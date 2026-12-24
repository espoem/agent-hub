# Architecture Documentation — Agent Hub Coordinator

This document describes the complete system architecture of **Agent Hub Coordinator (v2.0)** — a local and federatable multi-harness coordinator for `Claude Code`, `Google Antigravity` (including MCP Apps), `OpenCode`, `Pi Agent`, `GitHub Copilot`, `Zed (ACP)`, and local models (`Ollama` / `LM Studio` / `llama.cpp`).

---

## 1. Architectural Principles

1. **Zero-Implicit-State Discipline** — All operational state (tasks, breakers, quotas, policies, DAG runs, federated peers, shared memory) is persisted in `node:sqlite` (WAL mode) and validated via Zod v4 schemas.
2. **ToS-Safe by Default** — `src/core/tosCompliance.ts` enforces each harness provider's Terms of Service. The default `cross-harness-official-cli` mode coordinates distinct unmodified official CLI binaries (including `agy -p` as a subagent per updated Clause 6, ACP, and MCP Apps) through a per-vendor FIFO queue (max 1 concurrent call per vendor), blocking raw model proxies, OAuth token extraction, and unattended `cron` / `git-hook` runs without an API key; `strict-api-only` mode is available for enterprise deployments.
3. **Context Firewall, Defense-in-Depth & Transport Parity** — Worker transcripts, **Provenance Ledger** rows, and **Review Rounds** stay isolated inside SQLite v4 **Coordinator Context** behind a **Context Firewall**, while the **Root Session** receives only **Compact Result Envelopes** or **Escalation Payloads**. The two-layer **Context Verifier** validates **Model Catalog** metadata and live **Runtime** availability before dispatch across `15` **Role Profiles**. The `implementer` role and isolated writes combine a temporary `git worktree`, a configurable sandbox (`srt`, `microsandbox`, `docker`, `podman`, `bwrap`, `seatbelt`), **Lane Ownership** verification (`lane-check`), an automated Test & Lint Gate, worktree conflict detection, **High-Risk Triggers**, and mandatory human-in-the-loop review (including selective hunk application) consistently across MCP, HTTP REST, A2A, ACP, and the MCP App.
4. **Singleton Daemon and Thin Bridge Clients** — An Express 5 server on port `3000` (bound to `127.0.0.1` by default) atomically acquires `daemon.lock` (`O_CREAT | O_EXCL`, `0600` permissions) so at most one central instance runs per host, sharing a single FIFO queue and `CronScheduler`. All MCP harnesses connect via `agent-hub-http`, and stdio clients (`--mcp`, `--acp`) run as thin bridge processes targeting the central HTTP daemon (auto-starting it when needed).

---

## 2. System Context & Layer Architecture

```mermaid
flowchart TB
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
    RUN["Runner + EWMA + Circuit Breaker"]
    DAG["DAG Orchestrator + Lane Ownership + Best-of-N"]
    FED["A2A Federation (HTTPS + authEnvVar)"]
    MEM["Memory (FTS5 + Vector + TTL + Handoff + .ahub)"]
    FIN["FinOps Budgets + Scout Cache + OTLP"]
    SEC["DLP Guard + SHA-256 Hash-Chain + Patch Gate"]
    SCH["Cron / Git Hook Scheduler + Sync + Plugin SDK"]
  end

  subgraph Isolation["Isolation (execution/, workspace.ts, safeLaunch.ts)"]
    WT["Git Worktree (Isolated Branches)"]
    SB["Virtual machine (devvm) · cplt or srt for reading on the host"]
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
  Core --> CFG
```

### Directory and Module Map

| Path | Responsibility |
| :--- | :--- |
| `server.ts` | Express 5 HTTP singleton daemon (`daemon.lock`), Zod validation, Bearer auth for `/mcp`, `/a2a`, and `/api/*` (including `POST /api/tasks/dispatch`, `/api/dag/run`, `/api/best-of-n`), Vite/dist UI mounting. |
| `src/core/daemon.ts` | Atomic singleton lockfile (`0600`), stale PID auto-recovery, `ensureDaemonRunning()`, `stopDaemon()`, portable `AGENT_HUB_HOME` / `~/.agent-hub` paths. |
| `src/core/orchestrationConfig.ts` | Versioned `2026-12-18` **Model Catalog**, `15` **Role Profiles** across `14` `role_types`, **Executor Backends**, Layer 1 **Context Verifier**, and 7-step `effort` resolver with floor clamping. |
| `src/core/runtimeCatalog.ts` | Layer 2 live CLI **Runtime** catalog probes (`opencode`, `pi`, etc.) and SQLite TTL caching (`runtime_catalog_cache`). |
| `src/core/contextFirewall.ts` | **Context Firewall** allowlist envelopes (`minimal_handoff`, `decision_log`, `blind_eval`), provenance scrubbing, **Compact Result Envelopes**, and **Escalation Payloads**. |
| `src/core/nestingLease.ts` | Revocable bounded **Nesting Leases** (`max_depth: 5`, durable `orchestrator` gate, Ed25519 capability-token issuance/validation, SHA-256 token hashing) and cascading abort controllers. |
| `src/core/taskService.ts` | Shared dispatch/review pipeline (`dispatchAndPersistTask`, `reviewPendingTaskPatch`), Routing Policy DSL, Test & Lint Gate, and selective hunk application across transports. |
| `src/core/runner.ts` | What the hub uses to run agents. The parts are in `src/core/runner/`: `task.ts` (a whole task), `strategies.ts` (roles), `execute.ts` (one attempt and its queue), `cli.ts`, `openRouter.ts`, `localLlm.ts`, `simulator.ts` (where an attempt runs), and `shadow.ts` (benchmarks). Strategy execution (`fallback`, `race`, `independent_review`, `blind_eval`), **PoLL Jury** evaluation, **Working-Tree Invariance**, adaptive EWMA ordering, per-vendor FIFO queue, and the explicit start of every CLI run ([ADR-0009](adr/0009-explicit-and-contained-cli-runs.md)). |
| `src/core/agentProcesses.ts` | Ends everything a run left behind, also in other process groups, when the run or the hub ends. |
| `src/core/agentGit.ts` | Runs git on folders an agent could write to without starting hooks, monitors, or filters defined there. |
| `src/core/laneCheck.ts` | Disjoint **Lane Ownership** planner (`plan`), post-lane immutable base-commit diff auditor (`audit`), and anti-parallelism stop-check enforcement (`bugfix`, `sequential_plan`). |
| `src/core/bestOfN.ts` | **Best-of-N Run**: each candidate works in its own virtual machine, where the `--eval` command also judges it, and the winner waits for `review_patch`. |
| `src/core/workspace.ts` | The worktree of a writing task: preparing it, collecting its diff, applying an approved patch, and `confinePath`. |
| `src/core/roles.ts` | Whether a role may change files. |
| `src/core/execution/` | Core of unattended runs: one pure decision function, tables whose constraints refuse impossible states, reasons to wait, trace, and limits. `devvm.ts` runs the agents in virtual machines, `config/devvm/` describes their image. `driver.ts` holds the one queue of a database, `consent.ts` which CLIs may work in it, `check.ts` how lint and test judge the work in its virtual machine. See [ADR-0011](adr/0011-execution-core.md), [ADR-0012](adr/0012-unattended-runs-in-devvm.md), [ADR-0013](adr/0013-every-entry-uses-the-execution-core.md), [ADR-0014](adr/0014-real-models-on-real-work.md) for a trial with real models, and [ADR-0015](adr/0015-one-isolation-decided-by-the-hub.md). |
| `src/core/vmAgent.ts` | Connects the runner to `src/core/execution/`: decides from `place` where a backend works, submits a run from a snapshot of the folder, follows it, and brings its changes back into the worktree of the task. |
| `src/core/taskRecovery.ts` | Finishes the tasks of a hub that died: follows their runs and leaves their changes for approval. |
| `src/core/safeLaunch.ts` | Supervised runs without the hub (`safe-<cli>`), and the sandbox of a CLI that reads on this computer: tests cplt, then srt, starts the CLI with an explicit session id and limits, writes `supervised-runs.jsonl`, and reports changed hooks, skills, and settings. See [ADR-0010](adr/0010-supervised-runs-in-a-tested-sandbox.md). |
| `src/core/dag.ts` | Kahn topological planner, parallel waves, pre-spawn `lane-check`, **High-Risk Triggers**, shared memory propagation, and worktree rollback on failure. |
| `src/core/federation.ts` | Multi-hub A2A peer registration, URL validation (HTTPS + private/reserved/metadata blocking), deadline-bounded DNS resolution, Agent Card probing, and remote delegation with local fallback. |
| `src/core/federationTransport.ts` | Redirect-refusing `node:http`/`node:https` transport pinned to prevalidated DNS addresses with a shared DNS/connect/body deadline and response-size cap. |
| `src/core/sync.ts` | Idempotent `agent-hub-http` MCP/ACP harness sync, canonical `AGENTS.md` and `.agents/` **Managed Block** sync, **Harness Projections**, and active health probes. |
| `src/core/hubConfig.ts` | Reads and checks `config/agents.json`, and the settings the hub takes from its environment. |
| `src/core/store.ts` | The database of the hub. `src/core/store/` holds one layer per subject, and a layer uses only the ones below it: `database.ts` (connection, migrations, transactions), `events.ts`, `tasks.ts`, `coordinatorContext.ts`, `memory.ts`, `limits.ts`, `settings.ts`; `schema.ts` holds the SQL of the tables. SQLite WAL persistence (`node:sqlite`, `user_version = 6`), **Worker Runs**, **Provenance Ledger**, **Review Rounds**, **Guard Events**, FTS5 + vector search, SHA-256 hash chain, breakers, quotas, and checkpoints. |
| `src/core/finops.ts` | Predictive pre-handoff (`preHandoffThreshold`), **Quota Bands** (`GREEN` / `YELLOW` / `ORANGE` / `RED`, `UNKNOWN` without usable quota data; ORANGE defaults to `preHandoffThreshold`) with hysteresis below RED, FinOps budget status, semantic handoff compaction, and OTLP export. |
| `src/core/security.ts` | DLP secret redaction, SHA-256 hash-chain verification, AES-256-GCM encryption for `.ahub` memory bundles. |
| `src/core/perimeter.ts` | Host/Origin allowlist guard (`AGENT_HUB_ALLOWED_HOSTS`, loopback, `APP_URL`, concrete bind IP) plus exact-match CORS preflight, mounted before body parsing and store access. |
| `src/core/capabilityTokens.ts` | Domain-separated Ed25519 signing/verification for short-lived, claim-validated Nesting Lease capability tokens. |
| `src/core/mcpToolLock.ts` | Canonical full-definition hashing and fail-closed catalog verification against the version-2 `config/mcp-lock.json`. |
| `src/core/tosCompliance.ts` | Per-harness ToS policy, config auditing, and runtime guard against subscription policy violations. |
| `src/transports/mcpServer.ts` | MCP Streamable HTTP server (`delegate_role`, `dag_execute`, `best_of_n`, `task_inspect`, `review_patch`), MCP Prompts, Resource Subscriptions, and MCP App (`ui://agent-hub/diff-review`, `hub_app_state`). |
| `src/transports/stdioProxy.ts` | Thin MCP stdio-to-HTTP bridge forwarding JSON-RPC requests and `X-Agent-Hub-Run-Token` lease headers to the central HTTP daemon. |
| `src/transports/a2aHttp.ts` | A2A HTTP + SSE server (`message/send`, `tasks/get`, `tasks/cancel`), `/.well-known/agent-card.json`, and `dispatchAndPersistTask` parity with **Compact Result Envelopes**. |
| `src/transports/acpStdio.ts` | Agent Client Protocol (ACP) over JSON-RPC stdio for Zed/JetBrains (bridged to central HTTP daemon by default, standalone via `dispatchAndPersistTask` + `reviewPendingTaskPatch`). |
| `src/core/guardLedger.ts` | **Guard Ledger** ingest by cursor (file identity + byte offset) into `guard_events`, and the read-only summary behind `guard_ledger_summary` and `GET /api/guard/summary` (ADR-0008). |
| `src/cli/hub.ts` | CLI entry point (`--start`, `--stop`, `--status`, `--mcp`, `--http`, `--acp`, `--sync-harnesses`, `--sync-instructions`, `--verify-chain`, `--health-probe`, `--stats`). |

---

## 3. Task Execution, Fallback & Human Approval Sequence

```mermaid
sequenceDiagram
  autonumber
  participant U as User / Harness
  participant API as REST / MCP / A2A
  participant POL as Routing Policy & ToS Guard
  participant RUN as Runner (EWMA + Breaker)
  participant SB as Virtual Machine + Worktree
  participant GATE as Test & Lint Gate
  participant DB as SQLite WAL + Hash-Chain

  U->>API: dispatch(role, prompt, contextId, targetFiles)
  API->>POL: Evaluate DSL rules + ToS Compliance
  alt ToS violation (e.g. cron/fanout on consumer subscription)
    POL-->>API: Block + reason (tos_blocked)
    API-->>U: 400 / safe rejection without CLI spawn
  else Allowed
    POL->>RUN: Effective role, approval, gate
    RUN->>DB: Check Scout Cache, FinOps budget & quotas (>= 85% pre-handoff)
    RUN->>DB: Load shared memory (FTS5 + hybrid) and handoff capsule
    RUN->>SB: Create worktree + submit the run to its virtual machine
    SB-->>RUN: Agent output + unified diff (on 429 -> breaker OPEN + fallback next agent)
    opt Role that writes
      RUN->>GATE: Run lint & test in the virtual machine + detect worktree conflicts + High-Risk Triggers
      GATE-->>RUN: VerificationGateReport + EscalationPayload (patch_approval / high_risk_gate)
      RUN->>DB: Persist input-required task + worker_runs + provenance_ledger in Coordinator Context
      API-->>U: Compact Result Envelope + Escalation Payload (Web UI or MCP App widget)
      U->>API: review_patch (approve / revise / reject, selectedHunks)
      API->>DB: Apply approved hunks + cleanup worktree + SHA-256 audit
    end
    API-->>U: Compact Result Envelope + task_inspect drill-down + OTLP traceId
  end
```

---

## 4. Task & Circuit Breaker State Machines

```mermaid
stateDiagram-v2
  state "Task Lifecycle (TaskRecord)" as TaskSM {
    [*] --> queued
    queued --> running : Runner starts
    running --> completed : Read-only / no approval required
    running --> input_required : Diff ready (post-Gate)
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
  }
```

---

## 5. Where a Task Runs

The hub decides this from the role and from `place` in the backend's configuration. A request cannot change it. See [ADR-0015](adr/0015-one-isolation-decided-by-the-hub.md).

```mermaid
flowchart LR
  REQ["Task with a role"] --> WHERE{"Role may write, or place.read = vm?"}
  WHERE -->|"yes"| SNAP["Snapshot of the folder, .gitignore respected"]
  SNAP --> VM["Virtual machine of this run (devvm)"]
  VM --> CHECK["Writing role: lint + test in the same machine"]
  CHECK --> TREE["Changes in a worktree of the task, wait for approval"]
  WHERE -->|"no, place.read = host"| TEST{"Live test of the sandbox"}
  TEST -->|"cplt holds"| CPLT["CLI in cplt"]
  TEST -->|"only srt holds"| SRT["CLI in srt"]
  TEST -->|"neither"| NEXT["CLI does not start, next agent of the role"]
```

---

## 6. Hierarchical DAG Orchestrator & A2A Multi-Hub Federation

```mermaid
flowchart TB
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
  REM -->|"Timeout / error"| LOC["Automatic local fallback (local runner)"]
```

---

## 7. SQLite WAL Data Model (`data/agent-hub.sqlite`, `user_version = 6`)

```mermaid
erDiagram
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
  GUARD_LEDGER_CURSORS ||..o{ GUARD_EVENTS : "positions ingest of (source_file)"
```

---

## 8. Security Architecture Summary

- **No shell interpolation**: All child processes (`git`, CLI agents, `devvm`, `cplt`, `srt`) run via `spawn(..., { shell: false })` with strict path and argument validation.
- **Path confinement (`confinePath`)**: User-supplied working directories are confined within the repository root to prevent path traversal attacks.
- **Sync root guard (`src/core/sync.ts`)**: Harness sync (`--sync-harnesses`, `/api/sync/harnesses`) and instruction sync (`--sync-instructions`, `sync_instructions`, `/api/sync/instructions`) refuse a working directory whose real path is the home directory or one of its parents, so project-scoped files never become global harness configuration. Symlinks are resolved before the comparison, and a refused root's `AGENTS.md` and `.agents/` are not read.
- **Zero raw secrets in DB or UI**: The DLP filter redacts keys before persistence; A2A federation stores only the server environment variable name (`authEnvVar`).
- **Local HTTP perimeter (`src/core/perimeter.ts`)**: Requests must carry a loopback `Host`, an `APP_URL` host, an explicit `AGENT_HUB_ALLOWED_HOSTS` exact `host[:port]` entry, or a concrete non-wildcard bind IP; wildcard binds add no hosts. Any `Origin` header must match loopback, `APP_URL`, an allowed host's `http`/`https` origin, or optional `AGENT_HUB_ALLOWED_ORIGINS`. Opaque `Origin: null` is admitted only for GET/HEAD on `/mcp-app.html` and `/assets/*` public static paths. Exact-match CORS/preflight (no wildcard, no credentials) is emitted only for allowlisted origins; direct `/api` access from opaque iframes remains unsupported. Rejected requests return `403 LOCAL_PERIMETER_DENIED` before body parsing, rate limiting, or store access in both `server.ts` and the `src/cli/hub.ts` HTTP daemon; wildcard binds without an external host log a startup warning.
- **Federation guardrails**: Enforces HTTPS outside local loopback development endpoints, blocks private/loopback/link-local/metadata/reserved IPv4 and IPv6 ranges (including IPv4-mapped, IPv4-compatible, IPv4-translated, NAT64, 6to4, documentation, and site-local prefixes), resolves non-literal hostnames within the peer deadline, and connects through a pinned `node:http`/`node:https` transport whose socket lookup returns only prevalidated addresses. Redirects are refused without forwarding auth headers, DNS/connect/headers/body share one deadline, and response bodies are size-capped before JSON parsing (`src/core/federation.ts`, `src/core/federationTransport.ts`). Residual risk: the OS resolver is trusted at resolution time, a public peer can itself proxy to internal services, and peers relying on redirects must configure the final URL.
- **Ed25519 capability tokens (`src/core/capabilityTokens.ts`)**: Nesting Lease tokens are short-lived, domain-separated (`hub-cap:v1:`) Ed25519-signed claims carrying non-empty subject, task/root IDs, depth, valid route, allowed tools, issued-at, and expiry; standalone verification rejects future-issued, non-positive-lifetime, and malformed claims. Tokens remain revocable via the in-memory registry and are stored only as SHA-256 hashes. Tool allowlisting is enforced at the MCP protocol call boundary and for JSON-RPC batch requests, including the headless HTTP daemon.
- **MCP tool lockfile (`config/mcp-lock.json`, `src/core/mcpToolLock.ts`)**: The complete SDK-advertised tool definition (`name`, `title`, `description`, draft-7 input/output schemas, `annotations`, `execution`, `_meta`, and any future advertised fields) is pinned with the `hub-mcp-tool-lock:v2:` domain and `definitionSha256` entries. Verification runs at the `tools/list` and `tools/call` protocol boundaries (catching `registerTool`, legacy `tool()`, and `RegisteredTool.update` drift), requires exact catalog-set equality, and seals eagerly during server construction; `server.ts` and the headless daemon load and validate the manifest once before listening. Startup/construction fails closed with `MCP_TOOL_LOCK_INVALID`, `MCP_SCHEMA_HASH_MISMATCH`, or `UNAPPROVED_MCP_TOOL`; `npm run mcp-lock` regenerates from actual `tools/list` output, and `npm run build` copies the manifest to `dist-server/config/mcp-lock.json`.
- **Pattern decision record**: [CONTROL_PLANE_MATRIX.md](CONTROL_PLANE_MATRIX.md) maps every Batches 8 & 9 pattern ID to existing coverage, this change's strengthened seams, or an explicit deferred gap with rationale.
