# 5-Agent UX Design Review & 7-Agent Architecture Review — Interface Design & User Stories

This document summarizes the **5-Agent UX Design Review**, which evaluated the SolidJS 2.x user interface, information architecture, security boundaries, and detailed **User Stories** for all **13 small-effort (`S`) capabilities** from `ROADMAP_30_IDEAS.md`, together with the **7-Agent Architecture Review** covering the **Advanced Sandbox, DAG & Federation Track**.

## 5-Agent UX Design Review Panel

| # | Reviewer | Responsibility | Key Stance |
| :-: | :--- | :--- | :--- |
| **1** | **Systems Architect** (`Arch`) | Core modularity and data flows | Split the 13 small-effort features into 3 clean domain modules (`security.ts`, `finops.ts`, `sync.ts`) without bloating the router. |
| **2** | **Product UX Designer** (`UX`) | Information architecture and UI clarity | Do not add 13 separate tabs; preserve 6 calm sections and place each capability directly at the user decision point. |
| **3** | **Security Engineer** (`Sec`) | DLP, cryptography, and SSRF/path-traversal defense | Automatic DLP redaction before every SQLite write, AES-256-GCM + `scrypt` for `.ahub` bundles, and strict loopback enforcement for local LLMs. |
| **4** | **DX & Harness Integrator** (`DX`) | Multi-harness workflows (`agy`, `claude`, `opencode`, `pi`, `copilot`) | One-step sync for harness configs and `AGENTS.md`/`CLAUDE.md`, plus a shared MCP Prompts library without manual copy-paste. |
| **5** | **FinOps & Performance Analyst** (`Fin`) | Quotas, budgets, caching, and OTLP observability | Predictive pre-handoff at 85%, hard budget caps with automatic fallback to free/local tiers, and measurable savings in tokens and latency. |

---

## Interface Design Decisions (UI Consensus)

1. **Contextual integration of 13 features without navigation clutter** (*Surface: Whole app — 6 sidebar sections*)
   - All 5 reviewers rejected splitting navigation into 12+ tabs. Each small-effort feature lives inside an existing workspace:
   - **Overview & Dispatch**: Shared **MCP Prompt templates**, **Scout Cache HIT** indicator, and predictive **85% Pre-Handoff** signal.
   - **Agents & Fallbacks**: **Active Health Probe** for CLI binaries, warm daemons, local LLMs, and HALF-OPEN breaker recovery, alongside the **FinOps Budgets** table with editable daily/weekly caps and automatic hard fallback.
   - **Unified Event Log**: **SHA-256 Hash-Chain integrity** verification in one click, inline **DLP redaction** metrics, and **OTLP/JSON export**.
   - **Memory & Handoff**: **Semantic Compaction** toggle showing live token savings (%), transparent **DLP guard** on write, and encrypted **`.ahub` bundle** export/import.
   - **Harnesses & MCP App**: **CLI Sync** for 6+ harnesses, project-instruction generator (`AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`), and interactive **MCP Prompts** library.
   - **Resolved dissent**: FinOps initially requested a dedicated Costs tab; UX Designer and Systems Architect placed budget controls directly alongside the quota and breaker tables in Agents & Fallbacks.

2. **Security feedback without disruptive pop-ups** (*Surface: Unified Event Log + Memory & Handoff*)
   - DLP redaction runs transparently on the server on every write and reports the count of redacted secrets inline. SHA-256 hash-chain verification is available via a single button in the log header next to OTLP JSON export.
   - **Resolved dissent**: Security Engineer asked to block writes whenever a secret is detected; DX Integrator pushed through automatic redaction with an audit record so active agent runs do not stall.

3. **Semantic compaction as an opt-out toggle with live savings readout** (*Surface: Memory & Handoff -> Harness Handoff*)
   - The handoff capsule generator provides a Semantic Compaction checkbox (enabled by default) and immediately displays the estimated token difference and percentage saved (typically 40–70%) next to the envelope.
   - **Resolved dissent**: Systems Architect wanted access to the full uncompressed capsule for deep debugging — the toggle lets operators switch between full and compacted envelopes at any time.

4. **Unified harness and project-instruction sync with safe preview** (*Surface: Harnesses & MCP App*)
   - Before writing files (`.mcp.json`, `opencode.json`, `.vscode/mcp.json`, `AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`), the UI always shows exact status (`create` / `update` / `unchanged`) and supports dry-run preview or targeted writes inside the repository.
   - **Resolved dissent**: Security Engineer required strict path confinement to the repository root and default dry-run mode in both UI and CLI (`--sync-harnesses --write`).

---

## User Stories & Acceptance Criteria (Small-Effort Capabilities)

### 1. Predictive Pre-Handoff and Semantic Compaction Near Quota Limits
- **Persona**: Developer switching between Claude Code and Antigravity / OpenCode.
- **Story**: As a developer, I want the hub to warn me at 85% of the primary agent rolling quota and pre-build a semantically compacted handoff capsule so I can continue on a fallback harness without breaking thread continuity and at half the token cost.
- **UI Surface**: Overview & Dispatch + Memory & Handoff.
- **Acceptance Criteria**:
  - When quota usage reaches >= 85%, a predictive pre-handoff event (`quota.pre_handoff`) fires in agent metadata and during dispatch.
  - The compacted handoff capsule visibly displays % saved and estimated tokens.
  - The receiving agent gets clean context without duplicate boilerplate.
- **Approval**: Approved 5/5 (Arch · UX · Sec · DX · Fin).

### 2. DLP Secret Redaction and Cryptographic Audit Trail
- **Persona**: Security-minded tech lead.
- **Story**: As a tech lead, I want certainty that no API key, JWT, or private key ever lands in shared memory or logs, and that I can cryptographically verify the integrity of the entire audit trail at any time.
- **UI Surface**: Unified Event Log + Memory & Handoff.
- **Acceptance Criteria**:
  - Writing text containing an API key or JWT to memory or logs is automatically redacted before persistence (`[REDACTED:...]`).
  - Every new row in the `events` table stores a SHA-256 hash chained from the previous entry.
  - The Verify SHA-256 Chain action confirms validity of all rows or highlights tampered sequence numbers.
- **Approval**: Approved 5/5 (Arch · UX · Sec · DX · Fin).

### 3. Budget Caps, Active Health Probe, and Local Offline LLM Fallback
- **Persona**: Engineer working offline or under a strict budget cap.
- **Story**: As an engineer, I want to configure daily and weekly budget caps per harness, run an active health probe across all CLIs and local LLMs (Ollama / LM Studio), and know that hitting the cap automatically routes tasks to a free or local offline tier.
- **UI Surface**: Agents & Fallbacks.
- **Acceptance Criteria**:
  - Per-harness budgets can be edited and persisted in SQLite with soft warning (80%) and hard fallback (100%) to free/local tiers.
  - A one-click active health probe checks binaries, warm daemons, and local LLM endpoints, recovering `HALF_OPEN` breakers.
  - The local LLM tier (`local-llm`) communicates strictly over localhost/loopback OpenAI-compatible endpoints.
- **Approval**: Approved 5/5 (Arch · UX · Sec · DX · Fin).

### 4. One-Step Sync for 6+ Harnesses, Project Instructions, and MCP Prompts
- **Persona**: Developer using 4+ AI tools in a single repository.
- **Story**: As a developer, I want to synchronize MCP configs for all harnesses in one step, project pinned memory into `AGENTS.md` / `CLAUDE.md` / `copilot-instructions.md`, and launch shared prompt templates from both UI and MCP.
- **UI Surface**: Harnesses & MCP App + Overview & Dispatch.
- **Acceptance Criteria**:
  - The CLI Sync preview shows config file status across all 6 harnesses and supports safe writing.
  - The instructions generator builds `AGENTS.md`, `CLAUDE.md`, and `.github/copilot-instructions.md` directly from shared SQLite memory.
  - The library of 5+ MCP Prompt templates is exposed via MCP `prompts/list` / `prompts/get` and runnable in one click from the UI.
- **Approval**: Approved 5/5 (Arch · UX · Sec · DX · Fin).

### 5. Semantic Scout Cache, OTLP Export, and Encrypted `.ahub` Memory Transfer
- **Persona**: Platform engineer managing observability and multi-machine workflows.
- **Story**: As a platform engineer, I want to accelerate repeated read-only `scout` queries with a semantic cache, export events as standard OpenTelemetry OTLP traces, and transfer shared memory across laptops in an encrypted `.ahub` archive.
- **UI Surface**: Overview + Unified Event Log + Memory & Handoff.
- **Acceptance Criteria**:
  - Repeated `scout` queries against the same repository tree hash return from cache in under 10 ms tagged `Cache HIT` (`cacheHit: true`).
  - The unified log can be inspected and downloaded in one click as standard OTLP/JSON (`resourceSpans`).
  - Exporting `.ahub` encrypts memory with AES-256-GCM + `scrypt` and SHA-256 integrity; importing with the correct passphrase merges safely.
- **Approval**: Approved 5/5 (Arch · UX · Sec · DX · Fin).

---

## 7-Agent Architecture Review — Advanced Sandbox, DAG & Federation Track

For large-effort (`L`) capabilities, the 5-agent panel expanded with two infrastructure specialists:

| # | Additional Reviewer | Responsibility | Key Stance |
| :-: | :--- | :--- | :--- |
| **6** | **SRE & Distributed Systems** | DAG waves, rollbacks, federation, and failover resilience | Deterministic Kahn topological DAG planning with worktree cleanup on failure and automatic local fallback when an A2A peer is unreachable. |
| **7** | **Sandbox & MicroVM Specialist** | `srt`, Microsandbox (`msb`), Docker/Podman, Seatbelt, `bwrap` | Configurable backend preference chain: Anthropic `srt` (proxy allowlist + `srt-settings.json`), Microsandbox microVM (`Sandboxfile` + vCPU/RAM limits), and rootless containers without shell injection. |

### Architecture Decisions (Advanced Track)

1. **Configurable Sandbox Runtime: `srt`, Microsandbox (`msb`), and Containers** (*Surface: Agents & Fallbacks -> Sandbox Configurator*)
   - All 7 architecture reviewers approved a unified `SandboxRuntimeConfig` stored in SQLite with a configurable `autoPreference` order (default `srt -> microsandbox -> bwrap -> seatbelt -> docker -> podman`), live binary probing, and dry-run previews for `srt-settings.json`, `Sandboxfile` YAML, and CLI argv.
   - **Resolved dissent**: Sandbox Specialist asked for a hard failure when a binary is missing; SRE and UX Designer enforced clear preview warnings and predictable auto-fallback so local development never stalls.

2. **Hierarchical DAG Orchestrator with Parallel Waves and Rollback** (*Surface: Overview & Dispatch -> Hierarchical DAG Orchestrator*)
   - Kahn topological sorting guarantees acyclicity before execution, independent nodes in a wave run concurrently with shared memory and ToS guardrails (`dag-node` blocks parallel burst on consumer subscriptions), and `abortOnFailure` cleans up all created worktrees.
   - **Resolved dissent**: FinOps warned against uncontrolled fan-out; Systems Architect and SRE capped graphs at 16 nodes with a final integrator node for clean synthesis.

3. **A2A Federation of Remote Agent Hub Instances Without Secret Leakage** (*Surface: Agents & Fallbacks -> A2A Federation (Remote Workers)*)
   - Remote peers are verified via live `/.well-known/agent-card.json` probes, require HTTPS (HTTP allowed only for localhost testing), block cloud metadata IP ranges, and never persist Bearer tokens in SQLite — storing only the env variable name (`authEnvVar`) read strictly on the server.
   - **Resolved dissent**: DX Integrator asked for quick token paste in the UI; Security Engineer and Systems Architect required environment-variable references and automatic local fallback when peers are unavailable.

### User Stories (Advanced Track)

1. **Configurable Sandbox Backend with Policy Preview**
   - **Persona**: Security engineer & developer running isolated agents (*Surface: Agents & Fallbacks -> Sandbox Configurator*).
   - **Story**: As a developer, I want to switch and configure the sandbox backend across `srt` (domain allowlist, `denyRead`/`denyWrite`), Microsandbox microVM (image, vCPU, RAM, `Sandboxfile`), and Docker/Podman from the UI and API, and inspect the generated policy before execution.
   - **Acceptance Criteria**: Changes to `defaultMode`, `autoPreference`, `srt` domains, and Microsandbox resources persist in SQLite and take effect immediately; Probe Backends checks `srt`, `msb`, `bwrap`, `sandbox-exec`, `docker`, and `podman` on PATH; dry-run preview renders the exact command plus `srt-settings.json` or `Sandboxfile` YAML without spawning a process.
   - **Approval**: Approved 7/7 (Arch · UX · Sec · DX · Fin · SRE · Kernel).

2. **Hierarchical DAG Decomposition and Wave Rollback**
   - **Persona**: Tech lead coordinating complex multi-phase changes (*Surface: Overview & Dispatch -> Hierarchical DAG Orchestrator*).
   - **Story**: As a tech lead, I want to decompose a complex objective into a DAG (Planner -> Parallel Sub-Tasks -> Integrator), validate cycle-free waves up front, and automatically clean up isolated worktrees on partial failure.
   - **Acceptance Criteria**: The DAG validator plans parallel waves and rejects cycles or missing dependencies; each wave persists outputs to shared memory and passes them to downstream nodes up to the final integrator; DAG run history is persisted in SQLite and visible in the UI with per-node results.
   - **Approval**: Approved 7/7 (Arch · UX · Sec · DX · Fin · SRE · Kernel).

3. **A2A Multi-Hub Delegation with Local Fallback**
   - **Persona**: Team engineer using a remote GPU or build Agent Hub (*Surface: Agents & Fallbacks -> A2A Federation*).
   - **Story**: As a team member, I want to register a remote Agent Hub instance via A2A, probe its Agent Card, and delegate selected roles to it with safe env-var authentication and local fallback.
   - **Acceptance Criteria**: Peer registration requires HTTPS outside localhost, blocks cloud metadata IPs, and accepts only an env-var name instead of a raw token; probing fetches `/.well-known/agent-card.json` and records health status, latency, and skill count; when a remote peer fails, delegation smoothly falls back to the local hub and logs the fallback reason.
   - **Approval**: Approved 7/7 (Arch · UX · Sec · DX · Fin · SRE · Kernel).
