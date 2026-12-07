# Agent Hub Extension Roadmap — 30 Functional Capabilities (4-Agent Engineering Review)

This document captures **30 concrete functional capabilities** for the multi-harness agent coordinator (**Agent Hub**). Each item was independently scored by a **4-Agent Engineering Review Panel** on a **1–10** scale across two dimensions:

- **Importance (`I`)** — how significantly the capability improves fallback reliability, cross-harness handoffs (`agy`, `claude`, `opencode`, `pi`, `copilot`), unified memory, logging, or security.
- **Feasibility (`F`)** — how cleanly and realistically the capability builds on the core stack (TypeScript, Node.js 26 + `node:sqlite`, MCP / MCP Apps, A2A, ACP, SolidJS 2.x).
- **Composite Score (`Score`)** = `0.6 × Importance + 0.4 × Feasibility`.

## Review Panel Members

| Panel Member | Role & Evaluation Focus |
| :--- | :--- |
| **1. Systems Architect** (`Arch`) | Layering, fallback resilience, and context portability across harnesses. |
| **2. Security Engineer** (`Sec`) | Sandboxing, secret protection, auditing, and write controls. |
| **3. DX & Harness Integrator** (`DX`) | Smooth workflows across `agy`, `claude`, `opencode`, `pi`, `copilot`, and MCP Apps. |
| **4. FinOps & Performance Analyst** (`Fin`) | Quotas, TTFT latency, token efficiency, and Node.js 26 feasibility. |

---

## Ranked Roadmap Summary (All 30/30 Items `S` + `M` + `L` Implemented)

| # | Capability | Category | Importance | Feasibility | Score | Effort | Status | Panel Votes (I/F: Arch · Sec · DX · Fin) |
| :-: | :--- | :--- | :-: | :-: | :-: | :-: | :-: | :--- |
| **1** | Automatic Quota Exhaustion Detection and Predictive Pre-Handoff | Routing & Fallback | **9.3** | **9.3** | **9.30** | S | **Done** | 9.6/9.4 · 8.2/9.0 · 9.8/9.2 · 9.7/9.5 |
| **2** | Unified Checkpoint & Replay from the Event Log | Handoff & Memory | **9.3** | **8.6** | **9.02** | M | **Done** | 9.8/8.6 · 8.8/8.5 · 9.7/8.4 · 8.7/8.7 |
| **3** | Semantic Context Compaction on Handoff | Handoff & Memory | **8.9** | **9.0** | **8.94** | S | **Done** | 8.9/9.1 · 7.8/9.0 · 9.1/8.8 · 9.6/9.1 |
| **4** | Secret Filter and DLP Guard in Event Log and Memory | Security & Sandbox | **8.7** | **9.3** | **8.94** | S | **Done** | 8.8/9.4 · 9.9/9.3 · 8.1/9.2 · 8.0/9.3 |
| **5** | FTS5 + Vector Hybrid Search in Unified Memory | Handoff & Memory | **9.0** | **8.8** | **8.92** | M | **Done** | 9.2/8.8 · 8.4/9.1 · 9.3/8.7 · 8.9/8.6 |
| **6** | Automated Config Generator for 6+ Harnesses (CLI Sync) | MCP & Harnesses | **8.6** | **9.4** | **8.92** | S | **Done** | 8.4/9.5 · 7.9/9.2 · 9.8/9.6 · 8.1/9.4 |
| **7** | Interactive MCP App Diff & Approval Widget Inside Chat | MCP & Harnesses | **9.0** | **8.7** | **8.88** | M | **Done** | 8.9/8.8 · 9.3/8.7 · 9.7/8.5 · 7.9/8.6 |
| **8** | Configurable Task-Based Fallback Profiles (Routing Policy DSL) | Routing & Fallback | **9.0** | **8.6** | **8.84** | M | **Done** | 9.1/8.7 · 9.2/8.6 · 8.7/8.5 · 9.0/8.8 |
| **9** | Local LLM Fallback Tier (Ollama / LM Studio / llama.cpp) | Routing & Fallback | **8.6** | **9.2** | **8.84** | S | **Done** | 8.4/9.3 · 9.0/9.2 · 8.2/9.1 · 8.8/9.3 |
| **10** | Budget Caps and FinOps Alerts (Daily/Weekly Limits per Harness) | Observability & FinOps | **8.5** | **9.2** | **8.78** | S | **Done** | 8.1/9.2 · 7.6/9.0 · 8.4/9.1 · 9.8/9.4 |
| **11** | Automated Verification Gate (Test & Lint Gate) Before Approval | Security & Sandbox | **8.9** | **8.5** | **8.74** | M | **Done** | 9.3/8.5 · 8.9/8.6 · 9.2/8.4 · 8.2/8.3 |
| **12** | Project Instructions Sync (AGENTS.md / CLAUDE.md / copilot-instructions) | MCP & Harnesses | **8.3** | **9.4** | **8.74** | S | **Done** | 8.2/9.4 · 7.8/9.2 · 9.4/9.5 · 7.6/9.3 |
| **13** | OpenTelemetry (OTLP) Export from the Unified Event Log | Observability & FinOps | **8.4** | **9.0** | **8.64** | S | **Done** | 8.5/9.1 · 8.0/8.9 · 8.2/8.9 · 9.0/9.0 |
| **14** | Adaptive Fallback Chain Ordering by Live Success Rate and TTFT | Routing & Fallback | **8.6** | **8.6** | **8.60** | M | **Done** | 8.8/8.4 · 7.5/8.8 · 8.6/8.5 · 9.3/8.6 |
| **15** | Semantic Cache for Read-Only `scout` Role Queries | Observability & FinOps | **8.3** | **8.9** | **8.54** | S | **Done** | 7.9/8.9 · 7.5/8.8 · 8.5/8.9 · 9.4/9.1 |
| **16** | Reusable Prompt & Workflow Template Library (MCP Prompts) | Collaboration & Workflow | **8.0** | **9.3** | **8.52** | S | **Done** | 7.7/9.3 · 7.8/9.1 · 8.9/9.4 · 7.4/9.2 |
| **17** | Configurable Sandbox Backend (srt, Microsandbox microVM, Docker/Podman, Seatbelt, bwrap) | Security & Sandbox | **8.7** | **8.2** | **8.50** | L | **Done** | 8.8/8.2 · 9.6/8.5 · 8.5/8.1 · 7.8/8.0 |
| **18** | Active Health Probe for HALF-OPEN Breakers and Warm Daemons | Routing & Fallback | **8.0** | **9.0** | **8.40** | S | **Done** | 8.0/9.1 · 7.4/9.0 · 8.3/9.0 · 8.2/8.8 |
| **19** | Memory Lifecycle: TTL, Versioning, and Stale-Fact Detection | Handoff & Memory | **8.5** | **8.2** | **8.38** | M | **Done** | 8.7/8.2 · 8.1/8.3 · 8.6/8.0 · 8.4/8.2 |
| **20** | Cryptographically Chained Audit Log (Hash-Chain Tamper Evidence) | Security & Sandbox | **7.7** | **9.4** | **8.38** | S | **Done** | 7.6/9.4 · 9.2/9.5 · 7.0/9.2 · 7.2/9.4 |
| **21** | Selective Hunk Application (Hunk-Level Patch Review) | Security & Sandbox | **8.5** | **8.1** | **8.34** | M | **Done** | 8.3/8.0 · 9.1/8.1 · 9.2/7.9 · 7.4/8.2 |
| **22** | Conflict Detection Across Parallel Git Worktree Tasks | Security & Sandbox | **8.5** | **8.1** | **8.34** | M | **Done** | 8.9/8.1 · 8.4/8.2 · 8.8/8.0 · 7.8/8.3 |
| **23** | Portable Memory Bundle Export and Import (Encrypted Archive) | Handoff & Memory | **7.8** | **9.0** | **8.28** | S | **Done** | 7.5/9.0 · 8.5/8.8 · 8.1/8.9 · 7.0/9.1 |
| **24** | Bidirectional MCP Resource Subscriptions for Live State Sharing | MCP & Harnesses | **8.3** | **8.1** | **8.22** | M | **Done** | 8.6/8.0 · 7.8/8.2 · 8.8/7.8 · 8.1/8.4 |
| **25** | Benchmark & A/B Evaluation Mode (Shadow Run Across Harnesses) | Observability & FinOps | **8.2** | **7.9** | **8.08** | M | **Done** | 8.2/7.9 · 7.5/8.0 · 8.4/7.8 · 8.6/7.7 |
| **26** | Hierarchical DAG Orchestrator (Planner -> Parallel Sub-Tasks -> Integrator) | Collaboration & Workflow | **8.8** | **6.9** | **8.04** | L | **Done** | 9.4/6.8 · 8.2/6.7 · 9.0/7.0 · 8.5/6.9 |
| **27** | Autonomous Background Task Scheduler (Cron & Git Hook Triggers) | Collaboration & Workflow | **7.9** | **8.2** | **8.02** | M | **Done** | 7.8/8.4 · 8.0/8.0 · 8.2/8.3 · 7.7/8.2 |
| **28** | Plugin SDK for Custom Harness Adapters and Community Strategies | MCP & Harnesses | **8.0** | **7.7** | **7.88** | M | **Done** | 8.4/7.7 · 7.6/7.4 · 8.5/7.9 · 7.5/7.8 |
| **29** | OS Sandbox Network Quarantine (Per-Role Domain Allowlist) | Security & Sandbox | **8.0** | **7.4** | **7.76** | M | **Done** | 8.0/7.4 · 9.7/7.2 · 7.2/7.1 · 7.3/7.8 |
| **30** | Multi-Hub Federation over A2A (Team / Remote Workers) | Collaboration & Workflow | **8.3** | **6.5** | **7.58** | L | **Done** | 8.6/6.5 · 8.4/6.2 · 7.9/6.6 · 8.3/6.8 |

---

## Related Documentation & Think Tank — Round 2

- **Think Tank — Round 2 (30 Production Proposals)**: [`docs/THINK_TANK_ROUND_2.md`](docs/THINK_TANK_ROUND_2.md)
- **Architecture Documentation (6 Mermaid Diagrams)**: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)
- **Operational SRE Runbook (8 Incident Playbooks)**: [`docs/RUNBOOK.md`](docs/RUNBOOK.md)
- **User Guide**: [`docs/USER_GUIDE.md`](docs/USER_GUIDE.md)
- **5-Agent UX Design Review & 7-Agent Architecture Review**: [`COUNCIL_5_UX_STORIES.md`](COUNCIL_5_UX_STORIES.md)
