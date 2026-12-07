# Agent Hub Coordinator

Agent Hub Coordinator (`agent-hub-coordinator` v2.0.0) is a local and federatable multi-harness coordinator for Claude Code, Google Antigravity (including MCP Apps), OpenCode, Pi Agent, GitHub Copilot, Zed (ACP), and local models via Ollama, LM Studio, or llama.cpp. It routes across a versioned `2026-12-04` **Model Catalog** and `15` **Role Profiles**, isolates raw transcripts and **Provenance Ledger** state in SQLite v3 **Coordinator Context** behind a **Context Firewall**, validates **Lane Ownership** and **Best-of-N Runs** in `git worktree` sandboxes, enforces per-vendor Terms of Service compliance and circuit breakers, and serves Web UI, REST/SSE, MCP (`/mcp`), A2A (`/a2a`), and ACP stdio transports with **Transport Parity** from a single daemon locked by `daemon.lock`.

## Prerequisites

- Node.js `>= 26.0.0` (uses `node:sqlite`, `process.loadEnvFile`, and `node:test`)
- Bun (`bun install` with `bun.lock`)
- Git `>= 2.30` (used for isolated `git worktree` branches and hunk-level patch review)
- Optional sandbox runtimes: `srt`, `msb` (Microsandbox), `docker`, `podman`, `bwrap`, or macOS `sandbox-exec`

## Quick start

1. Copy the example environment file and adjust optional variables as needed:

```bash
cp .env.example .env
```

2. Install dependencies:

```bash
bun install
```

3. Start the development server on `http://127.0.0.1:3000` (Web UI, REST/SSE `/api/*`, MCP `/mcp`, and A2A `/a2a`):

```bash
npm run dev
```

Optional `.env` settings include `AGENT_HUB_TOKEN` (Bearer token for `/api/*` outside `/api/health`, `/mcp`, and `/a2a`), `OPENROUTER_API_KEY` (for `openrouter-free`), `PORT` / `AGENT_HUB_PORT`, `AGENT_HUB_HOST`, `AGENT_HUB_HOME`, and `AGENT_HUB_DB`. See [.env.example](.env.example) and [Operations runbook](docs/RUNBOOK.md) for all environment variables.

## Scripts and CLI

| Command | Purpose |
| :--- | :--- |
| `npm run dev` | Start Express 5 and Vite development server (`tsx server.ts`) |
| `npm run format` | Format codebase with Oxfmt tab indentation (`oxfmt --write .`) |
| `npm run lint` | Run TypeScript type checking, Oxlint linting, and Oxfmt check (`tsc --noEmit && oxlint . && oxfmt --check .`) |
| `npm test` | Run core tests (`tsx --test src/core/*.test.ts`) |
| `npm run build` | Build frontend (`dist/`) and backend (`dist-server/`) |
| `npm run start:prod` | Run compiled production server (`NODE_ENV=production node dist-server/server.mjs`) |
| `npm run hub -- --start` | Start the singleton daemon |
| `npm run hub -- --status` | Check daemon status |
| `npm run hub -- --stop` | Stop the singleton daemon |
| `npm run hub -- --sync-harnesses --write` | Sync `agent-hub-http` MCP and ACP client configs |
| `npm run hub -- --sync-instructions --write` | Update fenced **Managed Blocks** in canonical `AGENTS.md`, `.agents/` rules, and **Harness Projections** without creating `CLAUDE.md` |
| `npm run hub -- --verify-chain` | Verify the SHA-256 event log hash chain |
| `npm run hub -- --health-probe` | Probe configured agent binaries and circuit breakers |
| `npm run hub -- --stats` | Print telemetry, breaker, and quota summary |

## Documentation

- [Domain glossary](GLOSSARY.md): Canonical Agent Hub domain terminology and avoided synonyms.
- [ADR-0001](docs/adr/0001-orchestrating-integration-and-coordinator-context-isolation.md): Orchestration integration, **Model Catalog**, **Context Firewall**, and retirement criteria.
- [Orchestrating cutover runbook](docs/ORCHESTRATING_CUTOVER.md): Automated **Parity Exit Gate** and **Dual-Run Shadow Verification** checklist.
- [Architecture](docs/ARCHITECTURE.md): System layers, transports, SQLite WAL schema, sandbox backends, DAG orchestrator, and security model.
- [User guide](docs/USER_GUIDE.md): Web UI sections, harness setup, sandbox configuration, hunk review, DAG runs, **Best-of-N Runs**, A2A federation, and `.ahub` memory bundles.
- [Operations runbook](docs/RUNBOOK.md): Environment requirements, production procedures, backups, SQLite v2/v3 rollback, token rotation, and incident playbooks.
