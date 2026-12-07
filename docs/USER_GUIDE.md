# User Guide — Agent Hub Coordinator

**Agent Hub Coordinator** unifies multiple AI developer tools (`Claude Code`, `Google Antigravity`, `OpenCode`, `Pi Agent`, `GitHub Copilot`, `Zed ACP`, and local `Ollama`/`LM Studio`) under a single coordinator with shared memory, automatic fallbacks, sandbox isolation, and security-checked patch reviews.

---

## 1. 5-Minute Quick Start

### Step 1: Install and Configure
Ensure **Node.js >= 26** and **Git** are installed.

```bash
cp .env.example .env
npm install
```

In `.env`, you can optionally configure:
- `OPENROUTER_API_KEY` — for free/fast models used in read-only and review roles.
- `AGENT_HUB_TOKEN` — to protect local API, MCP, and A2A routes with a Bearer token.

### Step 2: Start the Single Central Daemon
```bash
# Development mode (UI + API + MCP + A2A on port 3000)
npm run dev

# Or production build and global CLI install (`agent-hub`)
npm run build && npm link
agent-hub --start
agent-hub --status
```
Open **`http://localhost:3000`** in your browser. The hub atomically acquires `daemon.lock` (at most one central instance runs at a time), initializes the SQLite WAL database (`AGENT_HUB_HOME`, local repo, or `~/.agent-hub/data/agent-hub.sqlite`), and connects the live event stream.

### Step 3: Run Your First Task
1. Stay on **Overview & Dispatch** in the left navigation.
2. Select a role:
   - **`scout`** — fast read-only repository exploration (with semantic cache and hedged race).
   - **`architect`** — deeper analysis and change design with automatic fallback.
   - **`implementer`** — code edits in an isolated `git worktree` + sandbox with mandatory human approval.
   - **`reviewer`** / **`independent_review`** — cross-family adversarial review and synthesis.
3. Enter a prompt and click **Run Task**. (If no external CLI tools are installed yet, the hub safely uses the built-in `local-simulator` or local `Ollama`.)

---

## 2. Web UI Sections Overview

| Menu Section | What It Provides |
| :--- | :--- |
| **Overview & Dispatch** | Task dispatch, prompt template library, pending patch approvals (including selective hunks), **DAG Orchestrator**, and Cron/Git Hook scheduler. |
| **Agents & Fallbacks** | Live agent status, quotas, circuit breakers, adaptive EWMA scores, **Sandbox Configurator (`srt` / `microsandbox` / containers)**, **A2A Federation**, FinOps budgets, Routing Policy DSL, and Shadow A/B benchmark. |
| **Unified Event Log** | Live SSE stream of all cross-harness events, DLP secret-redaction stats, SHA-256 hash-chain verification, and OTLP export. |
| **Memory & Handoff** | Hybrid FTS5 + vector search, lifecycle tracking (TTL / stale-fact detection), handoff capsules, **Checkpoint & Replay**, and encrypted `.ahub` export/import. |
| **Harnesses & MCP App** | One-click **CLI Sync** for 6+ harnesses, canonical `AGENTS.md` / `.agents/` instruction sync, interactive **MCP App** widget preview (for Google Antigravity, Claude Code, etc.), ToS Compliance audit, and Plugin SDK. |
| **Roadmap (30 Ideas)** | Complete overview of the v1 roadmap (30/30 done), **Think Tank — Round 2 (30 production proposals)**, and records from the 5-Agent UX Design Review and 7-Agent Architecture Review. |
| **Documentation & Runbook** | Interactive architecture with live Mermaid diagrams, operational SRE runbook, and this user guide right inside the app. |

---

## 3. Connecting Your AI Harnesses

### Automatic Config Sync (Recommended)
In **Harnesses & MCP App**, click **Sync Configs** or run:

```bash
npm run hub -- --sync-harnesses --write
```

This generates or safely updates configurations using exclusively the unified HTTP entry **`agent-hub-http`** at `http://localhost:3000/mcp` (legacy `agent-hub-stdio` / `agent-hub-local` entries are removed automatically):
- **Claude Code** (`.mcp.json` -> `agent-hub-http`)
- **Google Antigravity** (`.agents/mcp_config.json` -> `agent-hub-http` + interactive **MCP App** widget `ui://agent-hub/diff-review`)
- **OpenCode**, **Pi Agent**, **GitHub Copilot (`.vscode/mcp.json`)** (all exclusively `agent-hub-http`), and **Zed (ACP stdio bridge -> central HTTP daemon)**

### Canonical Project Instructions
Read canonical `AGENTS.md` and `.agents/` plus pinned hub memory and update managed blocks in `AGENTS.md`, `.github/copilot-instructions.md`, and `.opencode/instructions.md` without overwriting unmanaged prose:

```bash
npm run hub -- --sync-instructions --write
```

---

## 4. Configuring the Sandbox (`srt` and `microsandbox`)

In **Agents & Fallbacks -> Sandbox Configurator**, you have full control over child-process isolation:

1. **Default Mode (`defaultMode`)**:
   - `auto` — automatically selects the first available backend from `autoPreference`.
   - Specific backend — pins `srt`, `microsandbox`, `docker`, `podman`, `bwrap`, `seatbelt`, or `none`.
2. **Anthropic Sandbox Runtime (`srt`)**:
   - Configure the binary path (`srt`), allowed outbound domains (`allowedDomains`, e.g., `registry.npmjs.org`, `github.com`), denied domains, and protected paths (`denyRead`: `~/.ssh`, `~/.aws`, `.env`).
   - Click **Preview srt** to inspect the exact generated `srt-settings.json` (temporary settings files are automatically removed when the agent exits).
3. **Microsandbox (`msb` hardware microVM)**:
   - Configure the binary (`msb`), container/VM image (`node:26-trixie-slim`), CPU count, RAM limit in MB, and host workspace mount (`/workspace`).
   - Click **Preview microsandbox** to view the exact `msb` command and equivalent `Sandboxfile` (YAML).
4. **Live Probe (`Probe Backends`)**:
   - Immediately checks `PATH` to see which sandbox runtimes are installed and ready on your machine.

---

## 5. Safe Code Edits (Worktree, Gate, and Hunk Review)

1. Dispatch a task in the **`implementer`** role (or enable isolation + approval).
2. The agent edits files exclusively inside its own temporary `git worktree` branch.
3. The hub automatically runs the **Test & Lint Gate** and checks for overlapping file edits across other pending tasks.
4. The task transitions to **`INPUT_REQUIRED`**:
   - Inspect the diff split by hunks in the Web UI or directly inside chat via the **MCP App widget**.
   - Select specific hunks and click **Approve**, send feedback (**Request Revision**), or discard the change (**Reject**).

---

## 6. Hierarchical DAG Orchestrator and A2A Federation

### Decomposing Large Tasks into Waves (DAG)
1. In **Overview & Dispatch**, open the **DAG Orchestrator** panel.
2. Enter an objective and click **Validate Waves** — the Kahn topological planner arranges nodes into sequential and parallel waves and rejects graphs containing cycles.
3. Keep **`abortOnFailure`** enabled (wave failures automatically clean up temporary worktrees) and click **Execute DAG**.

### Delegating to a Remote Hub (A2A Federation)
1. In **Agents & Fallbacks -> A2A Federation**, register a remote hub (HTTPS URL; plain HTTP is permitted only for `localhost`/`127.0.0.1`).
2. For authentication, enter only the **environment variable name** (e.g., `REMOTE_HUB_TOKEN`), never the raw secret — the hub reads it strictly on the server.
3. Click **Probe A2A** to verify `/.well-known/agent-card.json` and test delegation (if the remote host is unreachable, execution automatically falls back locally).

---

## 7. Portable Memory & Checkpoint & Replay

- **Checkpoint & Replay**: In **Memory & Handoff**, create an immutable checkpoint of an active thread (anchoring the event cursor, memories, and git HEAD) and replay it into another harness in one click.
- **Encrypted `.ahub` Bundle**: To move shared memory between work and home machines without cloud sync, enter a passphrase (min. 6 characters), export an `.ahub` bundle (AES-256-GCM + SHA-256 integrity), and import it on the target machine.

---

## 8. Useful CLI Commands Reference

| Command | Description |
| :--- | :--- |
| `agent-hub --start` / `--status` / `--stop` | Start, inspect, or cleanly stop the single central singleton HTTP daemon (port `3000`). |
| `agent-hub --mcp` (`npm run hub -- --mcp`) | Thin `stdio` bridge forwarding JSON-RPC to the central HTTP daemon (auto-starts it and shares one FIFO queue). |
| `agent-hub --http --port 3000` | Start a standalone MCP + A2A HTTP server without the UI (protected by the same singleton lockfile). |
| `agent-hub --acp` | Thin ACP JSON-RPC bridge for Zed/JetBrains connected to the central HTTP daemon. |
| `npm run hub -- --stats` | Print a summary of telemetry, circuit breakers, and quotas. |
| `npm run hub -- --sync-harnesses --write` | Generate/update MCP configurations for all supported harnesses. |
| `npm run hub -- --sync-instructions --write` | Update managed blocks in `AGENTS.md`, `.github/copilot-instructions.md`, and `.opencode/instructions.md` from canonical `AGENTS.md` + `.agents/` + hub memory. |
| `npm run hub -- --verify-chain` | Verify the cryptographic SHA-256 hash chain of the unified event log. |
| `npm run hub -- --health-probe` | Run an active health probe across all agents and warm daemons. |
| `npm run hub -- --detect-stale` | Evaluate TTL and staleness of memory entries against git. |
| `npm run hub -- --reset-breaker all` | Reset all open circuit breakers. |
| `npm run hub -- --list-plugins` | List plugins loaded from `./plugins/`. |
