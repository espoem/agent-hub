# User Guide — Agent Hub Coordinator

**Agent Hub Coordinator** unifies multiple AI developer tools (`Claude Code`, `Google Antigravity`, `OpenCode`, `Pi Agent`, `GitHub Copilot`, `Zed ACP`, and local `Ollama`/`LM Studio`) under a single coordinator with shared memory, automatic fallbacks, sandbox isolation, and security-checked patch reviews.

---

## 1. 5-Minute Quick Start

### Step 1: Install and Configure
Ensure **Node.js >= 26** and **Git** are installed.

```bash
cp .env.example .env
bun install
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

To start the daemon automatically on first MCP connect without managing an OS service, point your MCP client at the built-in stdio bridge (`node <REPO_PATH>/dist-server/cli.mjs`), or install the optional macOS `launchd` agent for login startup. See [RUNBOOK.md](RUNBOOK.md#automatic-startup).

### Step 3: Run Your First Task
1. Stay on **Overview & Dispatch** in the left navigation.
2. Select one of the `15` **Role Profiles**:
   - **`scout`** — fast read-only repository exploration (with semantic cache, **Working-Tree Invariance**, and hedged race).
   - **`architect`** — deeper analysis and change design across a verified **Fallback Chain**.
   - **`implementer`** — code edits in an isolated `git worktree` + sandbox with mandatory human approval. Writing roles always run isolated: without a usable sandbox or worktree the task ends with the reason `isolation_unavailable`, and `isolate: false` ends with `isolation_required`.
   - **`reviewer`** / **`juror`** (`independent_review` or `blind_eval`) — cross-family anonymized evaluation via the **PoLL Jury** without author provenance leakage.
3. Enter a prompt and click **Run Task**. The **Root Session** receives only a **Compact Result Envelope** or an **Escalation Payload**, while full **Worker Run** transcripts and the **Provenance Ledger** stay isolated in SQLite v4 **Coordinator Context** (inspectable via `task_inspect` and the Web UI). (If no external CLI tools are installed and simulator fallback is enabled, the hub can run `local-simulator` or local `Ollama`.)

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
In **Harnesses & MCP App**, click **Write selected** or run:

```bash
npm run hub -- --sync-harnesses --write
```

The sync writes into the hub's working directory. It refuses to write when that directory is your home directory or one of its parents, so start the hub from a project folder. Manage global harness configs outside agent-hub.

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

### Working in the terminal yourself (`safe-<cli>`)

Start `safe-claude`, `safe-opencode`, `safe-pi`, `safe-copilot`, or `safe-agy` in a project instead of the CLI itself. The arguments stay the same. The hub does not have to run.

```bash
mise install                    # cplt and srt in the pinned versions
npm run build && npm link       # puts the commands on PATH
cd ~/dev/my-project && safe-claude
```

- Before each start the launcher tests that the sandbox really refuses a write outside the project, the key folder, and a direct connection. It uses cplt, then srt. When neither passes, the CLI does not start.
- The agent writes to the project, its git folder, the CLI's own data, and temporary and cache folders. Git hooks are closed to it.
- `~/.agent-hub/supervised-runs.jsonl` keeps the session id, CLI, folder, sandbox, and commit of each run, also after Ctrl-C.
- At the end the launcher lists the hooks, skills, and settings that changed during the run. Check them before the next start.
- Commands that manage the CLI, such as `claude mcp list` or `claude auth login`, belong to the CLI itself, not to the launcher.

The optional `~/.agent-hub/supervised.json` opens paths for reading and local ports for all supervised runs. Do not open folders with keys. A CLI whose extensions or linked settings lie elsewhere needs them here, otherwise it reports `EPERM`. Local ports work under cplt only. `AGENT_HUB_SUPERVISED_DIR` moves both files elsewhere.

```json
{ "allowRead": ["~/.agents", "~/dev/my-extension"], "localPorts": [3000] }
```

## 5. Safe Code Edits (Worktree, Gate, and Hunk Review)

1. Dispatch a task in the **`implementer`** role (or enable isolation + approval).
2. The agent edits files exclusively inside its own temporary `git worktree` branch.
3. The hub automatically runs the **Test & Lint Gate** and checks for overlapping file edits across other pending tasks.
4. The task transitions to **`input-required`** with an **Escalation Payload** (`patch_approval` or `high_risk_gate`):
   - Inspect the diff split by hunks in the Web UI or directly inside chat via the **MCP App widget**.
   - Select specific hunks and click **Approve**, send feedback (**Request Revision**), or discard the change (**Reject**).

---

## 6. Hierarchical DAG Orchestrator and A2A Federation

### Decomposing Large Tasks into Waves (DAG) and Best-of-N Runs
1. In **Overview & Dispatch**, open the **DAG Orchestrator** panel or invoke `dag_execute` / `POST /api/dag/run`.
2. Declare disjoint **`owns`** globs on concurrent write nodes — pre-spawn `lane-check` `plan` rejects overlapping globs or parallel fan-out on `bugfix` and `sequential_plan` scopes, and post-lane `audit` checks changed files against the immutable `baseCommit`.
3. Changes touching **High-Risk Triggers** (`security_sensitive`, `public_contract`, `migration`, `architectural`, `broad_scope`, `ui_cli_behavior_change`, `> 300` diff lines, `> 5` files, or `unresolved_disagreement`) automatically enforce cross-family review and stage a `high_risk_gate` **Escalation Payload**.
4. Keep **`abortOnFailure`** enabled (wave failures automatically clean up temporary worktrees) and click **Execute DAG**.
5. For competitive candidates gated by a deterministic verification command, run a **Best-of-N Run** (`best_of_n` or `POST /api/best-of-n`, `2 <= N <= 5` or up to `20` with `allowLarge`), scoring worktrees under OS sandboxing and staging only the winning patch for human review.

### Delegating to a Remote Hub (A2A Federation)
1. In **Agents & Fallbacks -> A2A Federation**, register a remote hub (HTTPS URL; plain HTTP is permitted only for `localhost`/`127.0.0.1`).
2. For authentication, enter only the **environment variable name** (e.g., `REMOTE_HUB_TOKEN`), never the raw secret — the hub reads it strictly on the server.
3. Click **Probe A2A** to verify `/.well-known/agent-card.json` and test delegation (if the remote host is unreachable, execution automatically falls back locally).

---

## 7. Portable Memory & Checkpoint & Replay

- **Checkpoint & Replay**: In **Memory & Handoff**, create an immutable checkpoint of an active thread (anchoring the event cursor, memories, and git HEAD) and replay it into another harness in one click.
- **Encrypted `.ahub` Bundle**: To move shared memory between work and home machines without cloud sync, enter a passphrase (min. 6 characters), export an `.ahub` bundle (AES-256-GCM + SHA-256 integrity), and import it on the target machine.
- **Guard Ledger Summary**: `guard_ledger_summary` (MCP) and `GET /api/guard/summary?days=7&harness=&repo=&check=` read the **Guard Ledger** that guard hooks write in every harness and return blocks, asks, failed checks, and repeated error signatures by harness, repo, check, and day. Each call first ingests new ledger lines into `guard_events`; the ledger directory (`~/.agents/state/ledger/`, override `AGENT_HUB_GUARD_LEDGER_DIR`) is only read, and a missing directory returns an empty summary.
- **Dual-Run Cutover & Vocabulary**: Before retiring external orchestrating skills, follow the **Parity Exit Gate** in [Orchestrating cutover runbook](ORCHESTRATING_CUTOVER.md) and canonical terms in [Domain glossary](../GLOSSARY.md).

---

### Unattended runs in a virtual machine

The hub starts every CLI in a virtual machine of its own when its backend in `config/agents.json` has `"place": { "read": "vm", "write": "vm" }`. Do this once before the first use:

1. Install the pinned tools with `mise install` in the hub's folder.
2. Allow each CLI you want to use: `npm run hub -- --allow-unattended claude`. This covers cron jobs and git hooks too. On a subscription the provider may forbid automation, so decide for each account.
3. Save the key of each backend: `npm run hub -- --save-key claude-sub`. devvm asks for it in the terminal.

The first run builds the image of the virtual machines, which takes a few minutes. The folder of a task has to be in a git repository. Files that git ignores, such as `.env`, do not get into the virtual machine.

Work that cannot start waits. The status of its task says why, and which command you have to run if it waits for you. An MCP tool answers with the status `working` in that case, or after `defaults.unattended.replyAfterSeconds`, and `task_inspect` has the result later. At most as many virtual machines work at once as fit into `defaults.unattended.memoryBudgetGiB`.

Antigravity on a subscription reads on your computer when you start it. It writes and works unattended only in a virtual machine, with a Gemini API key.

To start one run without a task, describe it in a file. Every field is required:

```json
{
	"taskId": "fix-median",
	"repo": "/Users/me/project",
	"baseCommit": "<full commit id>",
	"cli": "claude",
	"model": "<full model id>",
	"effort": "low",
	"prompt": "Fix median.mjs so that node --test passes.",
	"maxAttempts": 2,
	"memoryGiB": 1,
	"settings": {
		"cpus": 2,
		"timeoutSeconds": 1800,
		"checkpointSeconds": 60,
		"setup": "true",
		"verify": "node --test",
		"verifySeconds": 300,
		"secret": null,
		"hosts": ["api.anthropic.com"]
	}
}
```

`npm run hub -- --run-unattended request.json` prints the id of the run and each step. The work ends up in `refs/agent-hub/runs/<run>` of your repository; look at it with `git log refs/agent-hub/runs/<run>`. If the command is stopped, give it the id of the run instead of the file and it goes on. It can run next to the hub: they share one queue. `hosts` lists what the agent and the project have to reach: the address of the model, and for example `registry.npmjs.org`. Linux packages, node, and GitHub are always allowed. `secret` names a secret that you saved with devvm; the agent sees only a placeholder.

## 8. Useful CLI Commands Reference

| Command | Description |
| :--- | :--- |
| `agent-hub --start` / `--status` / `--stop` | Start, inspect, or cleanly stop the single central singleton HTTP daemon (port `3000`). |
| `agent-hub --mcp` (`npm run hub -- --mcp`) | Thin `stdio` bridge forwarding JSON-RPC to the central HTTP daemon (auto-starts it and shares one FIFO queue). |
| `agent-hub --http --port 3000` | Start a standalone MCP + A2A HTTP server without the UI (protected by the same singleton lockfile). |
| `agent-hub --acp` | Thin ACP JSON-RPC bridge for Zed/JetBrains connected to the central HTTP daemon. |
| `npm run hub -- --runs` | List unattended runs and runs started with `safe-<cli>`, with harness and session id. |
| `npm run hub -- --run-unattended <request.json or run>` | Run an agent in a virtual machine of its own, or go on with a run that was stopped. |
| `npm run hub -- --allow-unattended <cli>` | Allow a CLI (`claude`, `opencode`, `pi`, `copilot`, `agy`) to work unattended with your account. `--forbid-unattended <cli>` takes it back. |
| `npm run hub -- --save-key <backend>` | Let devvm ask for the key of a backend and keep it. Agents see a placeholder. |
| `npm run hub -- --allow-hosts <run>` | Allow the addresses that a run was refused, and try again. `--deny-hosts <run>` ends the run. |
| `npm run hub -- --cancel-run <run>` | Stop an unattended run. Its saved work stays. |
| `npm run hub -- --trace <run>` | Print the steps of an unattended run, how long they took, and whether it needs you. Agents use the MCP tool `run_trace`. |
| `npm run hub -- --stats` | Print a summary of telemetry, circuit breakers, and quotas. |
| `npm run hub -- --sync-harnesses --write` | Generate/update MCP configurations for all supported harnesses. |
| `npm run hub -- --sync-instructions --write` | Update managed blocks in `AGENTS.md`, `.github/copilot-instructions.md`, and `.opencode/instructions.md` from canonical `AGENTS.md` + `.agents/` + hub memory. |
| `npm run hub -- --verify-chain` | Verify the cryptographic SHA-256 hash chain of the unified event log. |
| `npm run hub -- --health-probe` | Run an active health probe across all agents and warm daemons. |
| `npm run hub -- --detect-stale` | Evaluate TTL and staleness of memory entries against git. |
| `npm run hub -- --reset-breaker all` | Reset all open circuit breakers. |
| `npm run hub -- --list-plugins` | List plugins loaded from `./plugins/`. |
