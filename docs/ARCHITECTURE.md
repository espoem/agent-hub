# Architecture Documentation — Agent Hub Coordinator

This document describes the complete system architecture of **Agent Hub Coordinator (v2.0)** — a local and federatable multi-harness coordinator for `Claude Code`, `Google Antigravity` (including MCP Apps), `OpenCode`, `Pi Agent`, `GitHub Copilot`, `Zed (ACP)`, and local models (`Ollama` / `LM Studio` / `llama.cpp`).

---

## 1. Architectural Principles

1. **Zero-Implicit-State Discipline** — All operational state (tasks, breakers, quotas, policies, sandbox configuration, DAG runs, federated peers, shared memory) is persisted in `node:sqlite` (WAL mode) and validated via Zod v4 schemas.
2. **ToS-Safe by Default** — `src/core/tosCompliance.ts` enforces each harness provider's Terms of Service. The default `cross-harness-official-cli` mode coordinates distinct unmodified official CLI binaries (including `agy -p` as a subagent per updated Clause 6, ACP, and MCP Apps) through a per-vendor FIFO queue (max 1 concurrent call per vendor), blocking raw model proxies, OAuth token extraction, and unattended `cron` / `git-hook` runs without an API key; `strict-api-only` mode is available for enterprise deployments.
3. **Context Firewall, Defense-in-Depth & Transport Parity** — Worker transcripts, **Provenance Ledger** rows, and **Review Rounds** stay isolated inside SQLite v3 **Coordinator Context** behind a **Context Firewall**, while the **Root Session** receives only **Compact Result Envelopes** or **Escalation Payloads**. The two-layer **Context Verifier** validates **Model Catalog** metadata and live **Runtime** availability before dispatch across `15` **Role Profiles**. The `implementer` role and isolated writes combine a temporary `git worktree`, a configurable sandbox (`srt`, `microsandbox`, `docker`, `podman`, `bwrap`, `seatbelt`), **Lane Ownership** verification (`lane-check`), an automated Test & Lint Gate, worktree conflict detection, **High-Risk Triggers**, and mandatory human-in-the-loop review (including selective hunk application) consistently across MCP, HTTP REST, A2A, ACP, and the MCP App.
4. **Singleton Daemon and Thin Bridge Clients** — An Express 5 server on port `3000` (bound to `127.0.0.1` by default) atomically acquires `daemon.lock` (`O_CREAT | O_EXCL`, `0600` permissions) so at most one central instance runs per host, sharing a single FIFO queue, `WarmPool`, and `CronScheduler`. All MCP harnesses connect via `agent-hub-http`, and stdio clients (`--mcp`, `--acp`) run as thin bridge processes targeting the central HTTP daemon (auto-starting it when needed).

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
  Core --> CFG
```

### Directory and Module Map

| Path | Responsibility |
| :--- | :--- |
| `server.ts` | Express 5 HTTP singleton daemon (`daemon.lock`), Zod validation, Bearer auth for `/mcp`, `/a2a`, and `/api/*` (including `POST /api/tasks/dispatch`, `/api/dag/run`, `/api/best-of-n`), Vite/dist UI mounting. |
| `src/core/daemon.ts` | Atomic singleton lockfile (`0600`), stale PID auto-recovery, `ensureDaemonRunning()`, `stopDaemon()`, portable `AGENT_HUB_HOME` / `~/.agent-hub` paths. |
| `src/core/orchestrationConfig.ts` | Versioned `2026-12-04` **Model Catalog**, `15` **Role Profiles** across `14` `role_types`, **Executor Backends**, Layer 1 **Context Verifier**, and 7-step `effort` resolver with floor clamping. |
| `src/core/runtimeCatalog.ts` | Layer 2 live CLI **Runtime** catalog probes (`opencode`, `pi`, etc.) and SQLite TTL caching (`runtime_catalog_cache`). |
| `src/core/contextFirewall.ts` | **Context Firewall** allowlist envelopes (`minimal_handoff`, `decision_log`, `blind_eval`), provenance scrubbing, **Compact Result Envelopes**, and **Escalation Payloads**. |
| `src/core/nestingLease.ts` | Revocable bounded **Nesting Leases** (`max_depth: 5`, durable `orchestrator` gate, SHA-256 lease token hashing) and cascading abort controllers. |
| `src/core/taskService.ts` | Shared dispatch/review pipeline (`dispatchAndPersistTask`, `reviewPendingTaskPatch`), Routing Policy DSL, Test & Lint Gate, and selective hunk application across transports. |
| `src/core/runner.ts` | Strategy execution (`fallback`, `race`, `independent_review`, `blind_eval`), **PoLL Jury** evaluation, **Working-Tree Invariance**, adaptive EWMA ordering, per-vendor FIFO queue, and Warm Pool. |
| `src/core/laneCheck.ts` | Disjoint **Lane Ownership** planner (`plan`), post-lane immutable base-commit diff auditor (`audit`), and anti-parallelism stop-check enforcement (`bugfix`, `sequential_plan`). |
| `src/core/bestOfN.ts` | Sandboxed **Best-of-N Run** orchestrator across isolated `git worktree` candidates gated by `--eval` scoring and `review_patch` staging. |
| `src/core/sandbox.ts` | Configurable sandbox (`srt`, `microsandbox`, `docker`, `podman`, `bwrap`, `seatbelt`), live backend probes, dry-run previews, and temp file cleanup. |
| `src/core/dag.ts` | Kahn topological planner, parallel waves, pre-spawn `lane-check`, **High-Risk Triggers**, shared memory propagation, and worktree rollback on failure. |
| `src/core/federation.ts` | Multi-hub A2A peer registration, URL validation (HTTPS + cloud metadata blocking), Agent Card probing, and remote delegation with local fallback. |
| `src/core/sync.ts` | Idempotent `agent-hub-http` MCP/ACP harness sync, canonical `AGENTS.md` and `.agents/` **Managed Block** sync, **Harness Projections**, and active health probes. |
| `src/core/store.ts` | SQLite WAL persistence (`node:sqlite`, `user_version = 3`), **Worker Runs**, **Provenance Ledger**, **Review Rounds**, FTS5 + vector search, SHA-256 hash chain, breakers, quotas, and checkpoints. |
| `src/core/security.ts` | DLP secret redaction, SHA-256 hash-chain verification, AES-256-GCM encryption for `.ahub` memory bundles. |
| `src/core/tosCompliance.ts` | Per-harness ToS policy, config auditing, and runtime guard against subscription policy violations. |
| `src/transports/mcpServer.ts` | MCP Streamable HTTP server (`delegate_role`, `dag_execute`, `best_of_n`, `task_inspect`, `review_patch`), MCP Prompts, Resource Subscriptions, and MCP App (`ui://agent-hub/diff-review`, `hub_app_state`). |
| `src/transports/stdioProxy.ts` | Thin MCP stdio-to-HTTP bridge forwarding JSON-RPC requests and `X-Agent-Hub-Run-Token` lease headers to the central HTTP daemon. |
| `src/transports/a2aHttp.ts` | A2A HTTP + SSE server (`message/send`, `tasks/get`, `tasks/cancel`), `/.well-known/agent-card.json`, and `dispatchAndPersistTask` parity with **Compact Result Envelopes**. |
| `src/transports/acpStdio.ts` | Agent Client Protocol (ACP) over JSON-RPC stdio for Zed/JetBrains (bridged to central HTTP daemon by default, standalone via `dispatchAndPersistTask` + `reviewPendingTaskPatch`). |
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
  participant SB as Git Worktree + Sandbox
  participant GATE as Test & Lint Gate
  participant DB as SQLite WAL + Hash-Chain

  U->>API: dispatch(role, prompt, contextId, targetFiles)
  API->>POL: Evaluate DSL rules + ToS Compliance
  alt ToS violation (e.g. cron/fanout on consumer subscription)
    POL-->>API: Block + reason (tos_blocked)
    API-->>U: 400 / safe rejection without CLI spawn
  else Allowed
    POL->>RUN: Effective role, isolation, network policy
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
  }
```

---

## 5. Configurable Sandbox (`srt` & `microsandbox`)

```mermaid
flowchart LR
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
  CTR --> CTR_OUT["--rm --cap-drop=ALL --read-only --security-opt no-new-privileges --network=none|bridge"]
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

  N1 -.->|"Optional A2A federation"| FED{"assertSafeFederationUrl() HTTPS + block cloud metadata"}
  FED -->|"Bearer from process.env[authEnvVar]"| REM["Remote Agent Hub (/a2a message/send)"]
  REM -->|"Timeout / error"| LOC["Automatic local fallback (local runner)"]
```

---

## 7. SQLite WAL Data Model (`data/agent-hub.sqlite`, `user_version = 3`)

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
  SANDBOX_CONFIG {
    text id PK
    text config_json
    text updated_at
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
```

---

## 8. Security Architecture Summary

- **No shell interpolation**: All child processes (`git`, CLI agents, `srt`, `msb`, `docker`, `podman`, `bwrap`, `sandbox-exec`) run via `spawn(..., { shell: false })` with strict path and argument validation.
- **Path confinement (`confinePath`)**: User-supplied working directories are confined within the repository root to prevent path traversal attacks.
- **Zero raw secrets in DB or UI**: The DLP filter redacts keys before persistence; A2A federation stores only the server environment variable name (`authEnvVar`).
- **Federation guardrails**: Enforces HTTPS outside local loopback development endpoints and blocks internal cloud metadata addresses (`169.254.169.254`, `metadata.google.internal`, `fd00:ec2::254`).
