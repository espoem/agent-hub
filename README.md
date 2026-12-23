# Agent Hub Coordinator

Agent Hub Coordinator (`agent-hub-coordinator` v2.0.0) is a local and federatable multi-harness coordinator for Claude Code, Google Antigravity (including MCP Apps), OpenCode, Pi Agent, GitHub Copilot, Zed (ACP), and local models via Ollama, LM Studio, or llama.cpp. It routes across a versioned `2026-12-18` **Model Catalog** and `15` **Role Profiles**, isolates raw transcripts and **Provenance Ledger** state in SQLite v4 **Coordinator Context** behind a **Context Firewall**, validates **Lane Ownership** and **Best-of-N Runs** in `git worktree` sandboxes, enforces per-vendor Terms of Service compliance and circuit breakers, and serves Web UI, REST/SSE, MCP (`/mcp`), A2A (`/a2a`), and ACP stdio transports with **Transport Parity** from a single daemon locked by `daemon.lock`. Routing policy lives inside the hub (ADR-0007): callers may pass `tier` and a closed-set `domain` label (`security`, `ui`, `data-migration`, `backend-api`, `research-docs`, `testing`) to `delegate_role`, `delegate_agent`, DAG nodes, HTTP dispatch, and `coordinate`; when the label is absent, a fail-open classifier branch (local lexical first, optional model classifier under a 2.5 s budget with breaker and cache) fills it in, and every resolved **Routing Decision** is recorded in the events ledger. The TypeScript Model Catalog is authoritative for models and tiers; `config/agents.json` carries operator backend overrides validated against it at startup.

## Prerequisites

- Node.js `>= 26.0.0` (uses `node:sqlite`, `process.loadEnvFile`, and `node:test`)
- Bun (`bun install` with `bun.lock`)
- Git `>= 2.30` (used for isolated `git worktree` branches and hunk-level patch review)
- For supervised runs (`safe-<cli>`): `cplt` and `srt`, both pinned in `mise.toml` (`mise install`)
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

Optional `.env` settings include `AGENT_HUB_TOKEN` (Bearer token for `/api/*` outside `/api/health`, `/mcp`, and `/a2a`), `AGENT_HUB_ALLOWED_HOSTS` (exact `host[:port]` allowlist for non-loopback `Host` headers; wildcard binds do not add hosts), `AGENT_HUB_ALLOWED_ORIGINS` (exact browser origins admitted by the perimeter and exact-match CORS; `Origin: null` is limited to GET/HEAD of public MCP App assets), `OPENROUTER_API_KEY` (for `openrouter-free`), `OPENCODE_PASSWORD` (shared password for the `opencode` warm daemon on `127.0.0.1:4096`), `PORT` / `AGENT_HUB_PORT`, `AGENT_HUB_HOST`, `AGENT_HUB_HOME`, and `AGENT_HUB_DB`. See [.env.example](.env.example) and [Operations runbook](docs/RUNBOOK.md) for all environment variables.

## Scripts and CLI

| Command | Purpose |
| :--- | :--- |
| `npm run dev` | Start Express 5 and Vite development server (`tsx server.ts`) |
| `npm run format` | Format codebase with Oxfmt tab indentation (`oxfmt --write .`) |
| `npm run lint` | Run TypeScript type checking, Oxlint linting, and Oxfmt check (`node scripts/run-lint.mjs`) |
| `npm test` | Run core tests (`node scripts/run-tests.mjs`) |
| `npm run build` | Build frontend (`dist/`) and backend (`dist-server/`) |
| `npm run start:prod` | Run compiled production server (`NODE_ENV=production node dist-server/server.mjs`) |
| `npm run mcp-lock` | Regenerate the reviewed MCP tool-definition lockfile (`config/mcp-lock.json`) from the SDK-advertised `tools/list` output after an intentional tool change |
| `npm run hub -- --start` | Start the singleton daemon |
| `npm run hub -- --status` | Check daemon status |
| `npm run hub -- --stop` | Stop the singleton daemon |
| `npm run hub -- --sync-harnesses --write` | Sync `agent-hub-http` MCP and ACP client configs |
| `npm run hub -- --sync-instructions --write` | Update fenced **Managed Blocks** in canonical `AGENTS.md`, `.agents/` rules, and **Harness Projections** without creating `CLAUDE.md` |
| `npm run hub -- --verify-chain` | Verify the SHA-256 event log hash chain |
| `npm run hub -- --health-probe` | Probe configured agent binaries and circuit breakers |
| `safe-claude`, `safe-opencode`, `safe-pi`, `safe-copilot`, `safe-agy` | Run the CLI in your terminal inside a tested sandbox (`npm run build && npm link`, see the [user guide](docs/USER_GUIDE.md)) |
| `npx tsx scripts/sandbox-smoke.ts` | Verify OS sandbox probes and live `srt` execution when installed |
| `npm run hub -- --runs` | List unattended runs and runs started with `safe-<cli>`, with harness and session id |
| `npm run hub -- --run-unattended <request.json>` | Run an agent in a virtual machine of its own and save its work to `refs/agent-hub/runs/<run>` |
| `npm run hub -- --allow-unattended <cli>` | Allow a CLI (`claude`, `opencode`, `pi`, `copilot`, `agy`) to work unattended with your account. `--forbid-unattended <cli>` takes it back |
| `npm run hub -- --save-key <backend>` | Let devvm ask for the key of a backend and keep it. Agents see a placeholder |
| `npm run hub -- --allow-hosts <run>` | Allow the addresses that a run was refused, and try again. `--deny-hosts <run>` ends the run |
| `npm run hub -- --cancel-run <run>` | Stop an unattended run. Its saved work stays |
| `npm run hub -- --trace <run>` | Print what the hub did with an unattended run and why |
| `npm run hub -- --stats` | Print telemetry, breaker, and quota summary |

## CI/CD and Security Automation

- [Mise config](mise.toml): Pinned CI and local tooling (`node`, `bun`, `hk`, `pkl`, `actionlint`, `shellcheck`, `zizmor`, `gitleaks`, `trivy`, `@anthropic-ai/sandbox-runtime`, `cplt`), locked in [mise.lock](mise.lock).
- [Pre-commit hooks](hk.pkl): Formats and checks staged files with `oxfmt`, `oxlint`, `tsc --noEmit`, `actionlint`, `zizmor`, and `gitleaks`. Install locally with `mise install && mise exec -- hk install --mise` (or run `mise exec -- hk check --all`).
- [CI workflow](.github/workflows/ci.yml): Runs `workflow-lint` (`actionlint`, `shellcheck`, `zizmor`, `hk validate`) and `verify` (`npm run lint`, `npm test`, `npm run build`, built-artifact server/CLI smoke checks, plus conditional `srt`, `microsandbox`, `bwrap`, and `seatbelt` write-boundary checks on `ubuntu-latest` + `macos-latest`).
- [Security workflow](.github/workflows/security.yml): Runs CodeQL (`javascript-typescript`, `actions`), PR dependency review, `gitleaks` (with [.gitleaks.toml](.gitleaks.toml)), and Trivy filesystem scans.
- [Renovate config](renovate.json5): Tracks `bun.lock`, `mise.toml`/`mise.lock`, [hk.pkl](hk.pkl), pinned workflow action SHAs, `msb`, and `trivy` via the Mend Renovate GitHub App.

## Documentation

- [Domain glossary](GLOSSARY.md): Canonical Agent Hub domain terminology and avoided synonyms.
- [ADR-0001](docs/adr/0001-orchestrating-integration-and-coordinator-context-isolation.md): Orchestration integration, **Model Catalog**, **Context Firewall**, and retirement criteria.
- [Orchestrating cutover runbook](docs/ORCHESTRATING_CUTOVER.md): Automated **Parity Exit Gate** and **Dual-Run Shadow Verification** checklist.
- [Architecture](docs/ARCHITECTURE.md): System layers, transports, SQLite WAL schema, sandbox backends, DAG orchestrator, and security model.
- [Control-plane pattern matrix](docs/CONTROL_PLANE_MATRIX.md): Pattern-by-pattern gap decisions for Batches 8 & 9, including the local perimeter, Ed25519 capability tokens, DNS-resolved federation SSRF guard, and pinned MCP tool lockfile.
- [User guide](docs/USER_GUIDE.md): Web UI sections, harness setup, sandbox configuration, hunk review, DAG runs, **Best-of-N Runs**, A2A federation, and `.ahub` memory bundles.
- [Operations runbook](docs/RUNBOOK.md): Environment requirements, production procedures, backups, SQLite v2/v3 rollback, token rotation, and incident playbooks.
