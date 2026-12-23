# Agent Hub Coordinator

Agent Hub Coordinator (`agent-hub-coordinator`) is a local and federatable multi-harness coordinator for Claude Code, Google Antigravity (including MCP Apps), OpenCode, Pi Agent, GitHub Copilot, Zed (ACP), and local models (Ollama, LM Studio, llama.cpp). Operational state lives in SQLite WAL via `node:sqlite` (`data/agent-hub.sqlite`), code edits run in virtual machines and come back into a `git worktree`, and a single daemon (`daemon.lock`) serves the SolidJS Web UI, REST/SSE (`/api/*`), MCP (`/mcp`), A2A (`/a2a`), and ACP stdio transports.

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
- Linter: `npm run lint` (`node scripts/run-lint.mjs`: `tsc --noEmit`, `oxlint .`, and `oxfmt --check .` in parallel)
- Type check: `npx tsc --noEmit` (via `npm run lint`)
- Test: `npm test` (`node scripts/run-tests.mjs`: esbuild-bundles every `src/core/*.test.ts`, then `node --test` with a 120s per-test timeout)
- Build: `npm run build` (`vite build && node scripts/build-backend.mjs`)
- Pre-commit / workflow checks: `mise exec -- hk check --all`

### Quality guardrails

Rules learned from real sessions in this repository; each one is backed by something that enforces it.

- Never bypass hooks with `--no-verify`. In a fresh worktree, make `node_modules` available first (`ln -s /path/to/main/node_modules` or `bun install --frozen-lockfile`), then `mise exec -- hk check --all` must pass before committing. If hooks cannot resolve a binary, fix the environment, not the commit.
- Never commit `node_modules` (a worktree symlink once landed in a commit). Stage explicit paths; avoid `git add -A` in worktrees.
- Every bug fix ships with a regression or property test at the seam that broke. If an existing test encodes the bug, correct the test instead of preserving it.
- Use synthetic secrets in fixtures. Never paste a real key id, token, or account URL into a test or event.
- Verify claims against HEAD before trusting a transcript or handoff summary; past sessions reported fixes that missed a residual path.
- PR CI runs property tests at fixed seeds; the weekly `Property sweep` workflow explores new seeds. Reproduce a sweep failure with `AGENT_HUB_PROPERTY_SEED=<seed> npm test`.
- `npm test` builds into a per-worktree cache under `node_modules/.cache/tests/<hash>`; never delete another checkout's cache while it is running.
- All changes land through squash-merged PRs. Stacked PRs merge bottom-up, each retargeted to `main` after the one below merges.
