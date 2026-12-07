# Agent Hub Coordinator

Agent Hub Coordinator (`agent-hub-coordinator`) is a local and federatable multi-harness coordinator for Claude Code, Google Antigravity (including MCP Apps), OpenCode, Pi Agent, GitHub Copilot, Zed (ACP), and local models (Ollama, LM Studio, llama.cpp). Operational state lives in SQLite WAL via `node:sqlite` (`data/agent-hub.sqlite`), isolated code edits run in `git worktree` sandboxes, and a single daemon (`daemon.lock`) serves the SolidJS Web UI, REST/SSE (`/api/*`), MCP (`/mcp`), A2A (`/a2a`), and ACP stdio transports.

## Agent configuration layout

- `AGENTS.md` at the repository root is the primary instruction file. Never create `CLAUDE.md` or `.claude/`.
- `.agents/` is the primary canonical directory for repository agent policies, schemas, and skills (see `.agents/README.md`).
- `docs/agents/` holds Matt Pocock engineering skill configuration files.
- `docs/adr/` holds Architecture Decision Records.

## Agent skills

### Issue tracker

Issues and specs are tracked as GitHub issues in `espoem/agent-hub` via `gh` (`PRs as a request surface: no`). See `docs/agents/issue-tracker.md`.

### Triage labels

Five canonical triage labels (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout (`GLOSSARY.md` and `docs/adr/` at the repo root). See `docs/agents/domain.md`. Keep [README.md](README.md), [GLOSSARY.md](GLOSSARY.md), [docs/adr/](docs/adr/), `docs/` (`ARCHITECTURE.md`, `USER_GUIDE.md`, `RUNBOOK.md`, `ORCHESTRATING_CUTOVER.md`), and [src/core/docsData.ts](src/core/docsData.ts) aligned whenever behavior, schemas, transports, or domain terms change.

### Verify commands

- Formatter: `npm run format` (`oxfmt --write .`, tab indentation via `.oxfmtrc.json`)
- Linter: `npm run lint` (`tsc --noEmit && oxlint . && oxfmt --check .`)
- Type check: `npx tsc --noEmit` (via `npm run lint`)
- Test: `npm test` (`tsx --test src/core/*.test.ts`)
- Build: `npm run build` (`vite build && node scripts/build-backend.mjs`)
- Pre-commit / workflow checks: `mise exec -- hk check --all`
