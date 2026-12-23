# Operational SRE Runbook — Agent Hub Coordinator

This runbook supports operators and SRE engineers in deploying, monitoring, backing up, and resolving incidents in **Agent Hub Coordinator (v2.0)**.

---

## 1. Environment Requirements

| Component | Minimum Requirement | Notes |
| :--- | :--- | :--- |
| **Node.js** | `>= 26.0.0` | Requires built-in `node:sqlite`, `process.loadEnvFile`, and `node:test`. |
| **Git** | `>= 2.30` | Required for isolated `git worktree` sandboxes and hunk-level patch review. |
| **Supervised runs (`safe-<cli>`)** | `cplt` and `srt` from `mise install` | Without a sandbox that passes its test the CLI does not start |
| **Sandbox (optional)** | `srt`, `msb` (Microsandbox), `docker`/`podman`, `bwrap`, or macOS `sandbox-exec` | In `auto` mode, the hub automatically picks the first available backend in `autoPreference`. |
| **Local LLM (optional)** | Ollama / LM Studio (`http://127.0.0.1:11434/v1`) | Offline last-resort fallback with zero API cost and 100% local privacy. |

### Key Environment Variables (`.env`)

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `PORT` / `AGENT_HUB_PORT` | `3000` | Unified HTTP port for Web UI, REST/SSE, `/mcp`, and `/a2a` (shared by server and `--http`). |
| `AGENT_HUB_HOST` | `127.0.0.1` | Bind interface (loopback `127.0.0.1` locally; `0.0.0.0` in containerized preview). |
| `AGENT_HUB_HOME` | *(auto)* | Root directory for `config/agents.json`, SQLite DB, and `daemon.lock` (defaults to local repo or `~/.agent-hub`). |
| `AGENT_HUB_URL` | `http://127.0.0.1:3000` | Target URL of the central HTTP daemon for thin `--mcp`/`--acp` bridge processes. |
| `APP_URL` | `http://localhost:3000` | Public URL used when generating harness configs (`agent-hub-http`), the Agent Card, and the perimeter Host/Origin allowlist. |
| `AGENT_HUB_ALLOWED_HOSTS` | *(empty)* | Comma-separated exact `host[:port]` allowlist for non-loopback deployments. Wildcard binds (`0.0.0.0`/`::`) add no hosts; Cloud Run/LAN operators must set the exact ingress Host here or via `APP_URL` (a warning is logged when neither is set). |
| `AGENT_HUB_ALLOWED_ORIGINS` | *(empty)* | Comma-separated exact browser Origins admitted by the perimeter and exact-match CORS (no wildcard, no credentials). `Origin: null` is limited to GET/HEAD of `/mcp-app.html` and `/assets/*`. |
| `AGENT_HUB_DB` | `<AGENT_HUB_HOME>/data/agent-hub.sqlite` | Path to the SQLite WAL database. |
| `AGENT_HUB_VM_HOME` | `~/.agent-hub/vm` | Virtual machines of unattended runs, their image, saved sessions, and output. Keep the path short: sockets below it may have at most 104 characters. |
| `AGENT_HUB_TOKEN` | *(empty)* | Recommended for production — requires `Authorization: Bearer <token>` on `/mcp`, `/a2a`, and all `/api/*` routes (except lightweight `/api/health`). |
| `OPENROUTER_API_KEY` | *(empty)* | API key for the ToS-safe `openrouter-free` tier. |
| `OPENCODE_PASSWORD` | *(empty)* | Only for a backend with a `warm` section, which the bundled config no longer has. Shared password for the `opencode` warm daemon on `127.0.0.1:4096` (`OPENCODE_SERVER_PASSWORD` is the legacy alias). `opencode serve` always requires one: without it, the server generates a random password that the hub cannot relay (it spawns the daemon with ignored stdio), so sandboxed clients fail with `requires a password`. Set any strong random value (e.g. `openssl rand -hex 32`) for such a backend, then restart the daemon. |
| `AGENT_HUB_SELF` | *(empty)* | Self-agent ID to prevent recursive self-delegation. |
| `AGENT_HUB_DEBUG` | `0` | Set to `1` for verbose diagnostics on `stderr`. |

---

## 2. Standard Operating Procedures

### Startup and Build

```bash
# Development mode (Express 5 + Vite middleware, singleton lockfile)
npm run dev

# Production build (frontend dist/ + compiled backend dist-server/server.mjs & cli.mjs)
npm run build
npm run start:prod

# Manage the single central singleton daemon (global `agent-hub` bin after `npm link`)
node dist-server/cli.mjs --start
node dist-server/cli.mjs --status
node dist-server/cli.mjs --stop

# Static analysis (0 errors, 0 warnings) and unit tests
npm run lint
npm test
```

### Perimeter and federation notes

- **MCP tool lock**: `server.ts` and the headless `--http` daemon validate `config/mcp-lock.json` (version 2, full advertised tool definitions) once before listening and fail startup on a missing/corrupt/drifted manifest. After an intentional tool change run `npm run mcp-lock`; `npm run build` copies the manifest to `dist-server/config/mcp-lock.json`.
- **Non-loopback exposure**: Binding to `0.0.0.0`/`::` requires `APP_URL` or exact `AGENT_HUB_ALLOWED_HOSTS` entries for every ingress Host; otherwise remote requests receive `403 LOCAL_PERIMETER_DENIED`. Set `AGENT_HUB_TOKEN` and network/reverse-proxy controls before exposing non-loopback listeners. `AGENT_HUB_ALLOWED_ORIGINS` grants exact-match CORS only for the listed origins; opaque `Origin: null` is limited to GET/HEAD of `/mcp-app.html` and `/assets/*`.
- **Federation peers**: Peer URLs must use HTTPS outside localhost; private/reserved/NAT64/6to4/metadata addresses are rejected and DNS resolution is pinned to the socket. Peers that respond with HTTP redirects (including HTTP→HTTPS/canonical redirects) are rejected intentionally; register the final URL. DNS, connect, headers, and body share the peer `timeoutMs` budget (probe capped at 5 s), and responses are limited to 1 MiB before JSON parsing.

### Automatic startup

Choose between on-demand startup via the built-in stdio bridge (lowest overhead, no OS service required) and a persistent macOS `launchd` login agent (for always-on Web UI, HTTP MCP, and `CronScheduler`).

#### Option A: On-demand startup via stdio bridge (recommended, lowest overhead)

Build the backend once (`npm run build`), then point your MCP client at the built-in stdio-to-HTTP bridge (`dist-server/cli.mjs`). On first connection, the bridge calls `ensureDaemonRunning`, spawns the detached singleton HTTP daemon (`daemon.lock`, port `3000`), polls `/api/health`, and forwards JSON-RPC and SSE traffic (including MCP Apps UI metadata) to `/mcp`.

Example `~/.claude.json` entry for Claude Code (replace `<USER>` and `<REPO_PATH>` with your local paths; setting `AGENT_HUB_HOME` keeps one shared config, database, and lockfile regardless of which directory Claude Code opens in):

```json
{
	"mcpServers": {
		"agent-hub": {
			"type": "stdio",
			"command": "/Users/<USER>/.local/share/mise/shims/node",
			"args": ["<REPO_PATH>/dist-server/cli.mjs"],
			"env": {
				"AGENT_HUB_HOME": "<REPO_PATH>"
			}
		}
	}
}
```

Note: `npm run hub -- --sync-harnesses --write` writes project-local `.mcp.json` with `agent-hub-http` and prunes legacy stdio keys inside project config files, leaving global `~/.claude.json` untouched. Run it from a project folder: harness sync (`--sync-harnesses`, the **Write selected** button) and instruction sync (`--sync-instructions`, the **Sync selected** button, `sync_instructions`) refuse to write when the working directory is your home directory or one of its parents, because those files would then become global harness configuration.

#### Option B: Persistent startup on macOS (`launchd`)

If you use pure HTTP MCP configs (`agent-hub-http` at `http://127.0.0.1:3000/mcp`) or want the Web UI and `CronScheduler` running immediately at login, install a user `LaunchAgent` in `~/Library/LaunchAgents/com.espoem.agent-hub.plist`.

Build the backend first (`npm run build`). Because `launchd` does not load interactive shell profiles, use the `mise` node shim (or the absolute path from `mise which node`) so Node.js >= 26 resolves reliably, and include your tool directories in `PATH` so worker agents (`claude`, `agy`, `opencode`, `git`, `srt`) are reachable. Replace `<USER>` and `<REPO_PATH>` with your local paths:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>com.espoem.agent-hub</string>
	<key>ProgramArguments</key>
	<array>
		<string>/Users/<USER>/.local/share/mise/shims/node</string>
		<string><REPO_PATH>/dist-server/server.mjs</string>
	</array>
	<key>WorkingDirectory</key>
	<string><REPO_PATH></string>
	<key>EnvironmentVariables</key>
	<dict>
		<key>NODE_ENV</key>
		<string>production</string>
		<key>HOME</key>
		<string>/Users/<USER></string>
		<key>PATH</key>
		<string>/Users/<USER>/.local/share/mise/shims:/opt/homebrew/bin:/Users/<USER>/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
	</dict>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>ThrottleInterval</key>
	<integer>5</integer>
	<key>StandardOutPath</key>
	<string>/Users/<USER>/Library/Logs/agent-hub.out.log</string>
	<key>StandardErrorPath</key>
	<string>/Users/<USER>/Library/Logs/agent-hub.err.log</string>
</dict>
</plist>
```

Validate, load, and verify the service:

```bash
plutil -lint ~/Library/LaunchAgents/com.espoem.agent-hub.plist
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.espoem.agent-hub.plist
launchctl print "gui/$(id -u)/com.espoem.agent-hub" | grep -E 'state =|pid =|last exit code'

# Verify daemon health and Claude Code MCP connection
curl -fsS http://127.0.0.1:3000/api/health
node dist-server/cli.mjs --status
claude mcp list

# Restart after `npm run build`
launchctl kickstart -k "gui/$(id -u)/com.espoem.agent-hub"

# Stop and unload
launchctl bootout "gui/$(id -u)/com.espoem.agent-hub"
```

### Routine Health & Integrity Checks

```bash
# 1. Central HTTP server liveness and singleton PID
curl -sS http://localhost:3000/api/health
node dist-server/cli.mjs --status

# 2. Full cryptographic SHA-256 hash-chain audit
npm run hub -- --verify-chain

# 3. Active health probe across CLI binaries, warm daemons, and HALF-OPEN breakers
npm run hub -- --health-probe

# 4. Telemetry summary and OpenTelemetry (OTLP/JSON) export
npm run hub -- --stats
npm run hub -- --export-otlp > /tmp/agent-hub-otlp.json

# 5. Verify harness configuration compliance against provider Terms of Service
curl -sS http://localhost:3000/api/tos/audit

# 6. Verify OS sandbox backend probes (pass --require-ci-backends when srt + msb are installed)
npx tsx scripts/sandbox-smoke.ts
```

### CI/CD, Security & Dependency Operations

- **Tooling, Hooks & Workflows**: [`mise.toml`](../mise.toml) and [`mise.lock`](../mise.lock) pin `node`, `bun`, `hk`, `pkl`, `actionlint`, `shellcheck`, `zizmor`, `gitleaks`, `trivy`, and `srt`. [`hk.pkl`](../hk.pkl) configures `pre-commit` (`oxfmt`, `oxlint`, `tsc --noEmit`, `actionlint`, `zizmor`, `gitleaks git --staged`); activate locally with `mise install && mise exec -- hk install --mise`. [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) runs `workflow-lint` (`actionlint`, `shellcheck`, `zizmor`, `hk validate`) and `verify` (`npm run lint && npm test && npm run build`, a built-artifact `dist-server/server.mjs` `/api/health` and `dist-server/cli.mjs --stats` / `--verify-chain` smoke check, plus conditional `srt`, OS native `bwrap`/`seatbelt` write-boundary tests, and SHA-256-verified `microsandbox` checks on `ubuntu-latest` + `macos-latest`). [`.github/workflows/security.yml`](../.github/workflows/security.yml) runs CodeQL, PR `dependency-review`, `gitleaks` ([`.gitleaks.toml`](../.gitleaks.toml)), and Trivy (`HIGH,CRITICAL`).
- **Dependency & pin automation**: [`renovate.json5`](../renovate.json5) drives the Mend Renovate GitHub App (no PAT secret required) covering `bun.lock`, `mise.toml`/`mise.lock`, `hk.pkl`, pinned 40-char GitHub Action SHAs, `MSB_VERSION`, and `trivy`.
- **Branch protection**: Enable required status checks (`Workflow lint`, `Verify (ubuntu-latest)`, `Verify (macos-latest)`) on `main` manually in GitHub repository settings after the first green CI run.

### Backup and Restore

```bash
# Consistent online SQLite WAL backup without stopping the server
sqlite3 data/agent-hub.sqlite ".backup data/backup-$(date +%F-%H%M).sqlite"

# Restore from backup (while server is stopped)
cp data/backup-YYYY-MM-DD-HHMM.sqlite data/agent-hub.sqlite
rm -f data/agent-hub.sqlite-wal data/agent-hub.sqlite-shm

# Portable encrypted memory archive (.ahub, AES-256-GCM)
# -> Web UI: Memory & Handoff -> Export / Import .ahub bundle
# or API: POST /api/memory/bundle/export { "passphrase": "...", "scope": "all" }
```

### Rotating `AGENT_HUB_TOKEN` (Zero Data Loss)
1. Generate a new random 32-byte hex token: `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`.
2. Update `AGENT_HUB_TOKEN` in `.env` (or your secret manager).
3. Restart the server (`SIGTERM` drains in-flight requests for up to 3s, then closes remaining connections and exits 0; `CronScheduler` and `warmPool` are stopped as part of cleanup).
4. Run `npm run hub -- --sync-harnesses --write` and verify connected A2A peers with `POST /api/federation/peers/:id/probe`.

---

## 3. Incident Response Playbooks

### [P2] Open Circuit Breaker or 429 Rate-Limit Storm on Primary Harness
- **Symptoms**:
  - Tasks skip the primary agent (e.g., `claude-sub`) and route to a fallback tier.
  - Agents & Fallbacks displays `OPEN` state with a cooldown countdown or a pre-handoff alert `>= 85%`.
- **Diagnostics**:
  - Inspect `/api/overview` (`agents[].breaker` and `agents[].quotaStatus`) or run `npm run hub -- --stats`.
  - `hub_status` lists `quotaBands[]` (`GREEN` / `YELLOW` / `ORANGE` / `RED`, `UNKNOWN` without usable quota data) and writes nothing; dispatch records band changes in the Unified Event Log as `quota.band_changed`.
  - Check the Unified Event Log for the latest failure (`429`, `Retry-After`, timeout).
  - A closed breaker can still list its last error: a success decays the row (`failures`/`trips` reset) instead of deleting it. See [ADR-0005](adr/0005-breaker-decay-on-success.md).
- **Remediation**:
  1. Let automatic fallback handle traffic (e.g., `antigravity` / `opencode-go` / `local-llm`) — the handoff capsule preserves context.
  2. Once provider quota recovers, run `POST /api/health-probe` or manually reset the breaker:
     ```bash
     npm run hub -- --reset-breaker claude-sub
     ```
- **Prevention**: Keep `preHandoffThreshold` at `0.85` (and `defaults.quotaBands` at `yellow 0.70`, `orange` from `preHandoffThreshold` unless set, `red 1.0`, `hysteresis 0.05` between GREEN, YELLOW and ORANGE; configuration loading fails closed on unknown keys, non-finite or unordered values, or a hysteresis wider than a band) and configure a `local-llm` fallback (Ollama) for offline continuity.

### [P2] Task Rejected by ToS Compliance Guard or Antigravity 403 (Clause 6 / FIFO)
- **Symptoms**:
  - Task fails with a ToS guard error (`unattended_cron_prohibited`, `git_hook_prohibited`, `unofficial_binary_or_proxy_prohibited`, `same_harness_fanout_prohibited`, or `dag_fanout_prohibited` in `strict-api-only` mode).
  - `/api/tos/audit` reports a violation for an unofficial binary/proxy for Antigravity, duplicate vendor agent, or warns about `--agent` (~4x quota burn).
- **Diagnostics**: Call `GET /api/tos/audit` and `GET /api/queue`, or open the ToS & FIFO Queue panel in Harnesses & MCP App. Verify active mode (`cross-harness-official-cli` vs `strict-api-only`), unmodified `agy` binary, and absence of OAuth/proxy env vars.
- **Remediation**:
  1. For user-initiated multi-harness `race`, `independent_review`, `dag`, or `shadow-benchmark` runs, keep `cross-harness-official-cli` mode (max 1 concurrent run per vendor via FIFO queue via `PUT /api/tos/mode`).
  2. For Google Antigravity, use exclusively the unmodified official `agy -p` binary without OAuth shims or raw model proxies; prefer the default agent with `AGENTS.md` / `SKILL.md` instead of `--agent` (~4x quota burn since v1.5.17) and consider `"useAiCredits": false` plus telemetry disabled on personal accounts.
  3. On an Antigravity HTTP 403 lockout do not retry or set `force=true` — per updated Clause 6, suspension is isolated to Antigravity/Gemini CLI (without affecting Gmail/Drive/Photos); inspect `myaccount.google.com/permissions` before appealing.
  4. Never duplicate two agents under the same consumer subscription in one role; use API keys or local tiers (`local-llm`, `openrouter-free`) for unattended `cron` and `git-hook` runs.
- **Prevention**: After editing `config/agents.json`, run `npm test` and confirm `/api/tos/audit` reports zero critical findings.

### [P1] Sandbox Backend Failure (srt / microsandbox / docker / bwrap Unavailable)
- **Symptoms**:
  - Running the `implementer` role fails because the selected binary is missing or outbound network access is blocked inside the sandbox.
  - The sandbox probe reports the selected backend as unavailable.
  - A task ends with `isolation_unavailable` before the agent starts.
- **Diagnostics**:
  ```bash
  curl -sS -X POST http://localhost:3000/api/sandbox/probe
  ```
  In the UI, open **Agents & Fallbacks -> Sandbox Configurator** and run **Preview srt** / **Preview microsandbox** (`POST /api/sandbox/preview`).
- **Remediation**:
  1. Switch `defaultMode` to `auto` with an ordered `autoPreference` list so the hub selects an available backend safely.
  2. If an agent must fetch packages, add the specific domain to `srt.allowedDomains` (e.g., `registry.npmjs.org`) instead of disabling the sandbox.
  3. Go or Security-framework TLS clients (`agy`, `copilot`) reject srt's MITM CA with a TLS/x509 error unless the backend sets `enableWeakerNetworkIsolation: true` (already set for both). srt documents the trustd exfiltration trade-off in [ADR-0002](adr/0002-srt-mitm-trust-for-go-and-native-tls-clis.md); prefer dropping the CLI from isolated chains over enabling it globally.
  4. `isolation_unavailable` means that no enabled sandbox was found or the worktree could not be created (for example in a repository without a commit). The hub does not fall back to an unprotected run. A `srt` installed through mise is resolved from the hub's own `mise.toml`, so run `mise install` in the hub folder.
- **Prevention**: Verify `srt` (`@anthropic-ai/sandbox-runtime`) or `msb` (Microsandbox) binary availability (`which srt`, `which msb`, `which bwrap`) in CI/production provisioning scripts.

### [P1] Broken SHA-256 Audit Hash-Chain or Unexpected DLP Detection
- **Symptoms**:
  - The Unified Event Log banner or `npm run hub -- --verify-chain` reports `valid: false` and a specific `brokenAtSeq`.
  - Sudden spike in `totalRedactedSecrets` in the DLP summary.
- **Diagnostics**: Call `GET /api/events/verify-chain` to pinpoint the exact sequence number of the broken row, and audit file permissions on `data/agent-hub.sqlite` for out-of-band writes outside `server.ts`.
- **Remediation**:
  1. Immediately capture a forensic copy of `data/agent-hub.sqlite` (+ `-wal`, `-shm`).
  2. If a secret leaked in a prompt, rotate the affected credential at the provider right away (DLP masked it in SQLite, but it may appear in client input logs).
- **Prevention**: Set `chmod 600 data/agent-hub.sqlite`, enable `AGENT_HUB_TOKEN`, and back up SQLite outside the working directory regularly.

### [P2] Growing SQLite WAL File or Slow Database Writes
- **Symptoms**: `data/agent-hub.sqlite-wal` grows beyond tens of MB or `/api/overview` queries exceed 500 ms.
- **Diagnostics**: Check file sizes in `data/` (`ls -lh data/`) and running processes (`ps aux | grep hub`) holding open transactions.
- **Remediation**:
  ```bash
  sqlite3 data/agent-hub.sqlite "PRAGMA wal_checkpoint(TRUNCATE);"
  npm run hub -- --detect-stale
  ```
- **Prevention**: Run memory maintenance (`--detect-stale`) regularly and clear old Scout cache entries (`DELETE /api/cache/scout`).

### [P2] Merge Conflicts or Orphaned Git Worktrees After a Failed DAG Wave
- **Symptoms**: The hunk inspector warns about overlapping modified files across pending tasks; `git worktree list` shows stale temporary directories after a hard process kill (`SIGKILL`).
- **Diagnostics**: Run `git worktree list` and inspect `pendingApprovals` in `/api/overview`.
- **Remediation**:
  1. Resolve conflicting hunks in the UI via selective approval or reject the older patch. A patch that does not apply stays pending with its worktree, so it can be approved again once the conflict is gone.
  2. Clean up orphaned worktrees left by a crash using `git worktree prune`.
- **Prevention**: Keep `abortOnFailure: true` enabled on DAG runs and shut down the server cleanly with `SIGTERM`.

### [P2] An Unattended Run Failed or Its Virtual Machine Stayed

- **Symptoms**: `--run-unattended` ends with `failed` or prints `Kept <name>, it may hold unsaved work.`
- **Diagnostics**: `npm run hub -- --trace <run>` prints every step with its error and says whether the run needs you. The output of each attempt is in `~/.agent-hub/vm/saves/<run>.<attempt>.log`, that of the checks in `<run>.<attempt>.verify.log`.
- **Remediation**:
  1. Look at the saved work: `git log refs/agent-hub/runs/<run>` in the repository of the run.
  2. If the hub or the computer stopped in the middle, run `npm run hub -- --run-unattended <run>` with the id of the run.
  3. A virtual machine that stopped answering ends its run with `place_unavailable` and stays. Its work since the last checkpoint is only on its disk. Copy what you need before you delete it.
  4. If devvm or Lima is missing, run `mise install` in the hub's folder.

### [P2] A Task Stays in `working`

- **Symptoms**: The status of a task does not change, for example `Waits for permission to use this account unattended.`
- **Diagnostics**: The status text names the run and the reason. `npm run hub -- --trace <run>` prints its steps and errors.
- **Remediation**:
  1. Run the command from the status text: `--allow-unattended`, `--save-key`, or `--allow-hosts`. The run goes on by itself.
  2. `A VM cannot be made here` means that devvm or Lima does not work. The trace has the error, and the hub tries again every minute.
  3. Stop work you no longer want with `npm run hub -- --cancel-run <run>`.
- **After a crash**: The hub finishes these tasks at its next start. Changes wait for approval. If they cannot be prepared, the task fails and names the ref in which the work is.

### [P3] Unreachable Federated A2A Peer or Auth Failure (401 / Timeout)
- **Symptoms**: Peer probe (`POST /api/federation/peers/:id/probe`) reports `unreachable` or HTTP 401; federated tasks fall back to local execution.
- **Diagnostics**: Verify `curl -sS https://<peer>/.well-known/agent-card.json` succeeds, confirm the server environment variable named in `authEnvVar` is set, and ensure the peer URL uses HTTPS (plain HTTP is intentionally blocked outside `localhost`/`127.0.0.1`).
- **Remediation**: Add the missing environment variable to `.env` (e.g., `REMOTE_HUB_TOKEN=...`), restart the server, and re-run the A2A probe. Keep `fallbackToLocal: true` enabled during outages.
- **Prevention**: Probe peer health routinely before distributed runs and rotate shared tokens on a scheduled window.

### [P3] Exceeded FinOps Budget or Stuck Warm Daemon (opencode serve)
- **Symptoms**: FinOps panel reports a hard cap hit and switches to free/local tier, or `opencode` returns a connection error on `127.0.0.1:4096`.
- **Diagnostics**: Inspect `GET /api/finops/budgets` and `warmPool` status in `/api/overview`.
- **Remediation**:
  1. To raise a limit temporarily, adjust the daily/weekly cap in **Agents & Fallbacks -> FinOps Budgets**.
  2. A clean server restart (`SIGINT`/`SIGTERM`) terminates stuck warm daemons; otherwise check port 4096 (`lsof -i :4096`).
- **Prevention**: Configure a conservative `softWarnRatio` (`0.8`) and keep `hardFallbackToFree` enabled so budgets never overrun unexpectedly.

---

## 4. Upgrade Checklist

1. Create an online backup of `data/agent-hub.sqlite`.
2. Pull the updated source code and run `bun install`.
3. Verify the automated **Parity Exit Gate** (`npm run format && npm run lint && npm test && npm run build`) per [ORCHESTRATING_CUTOVER.md](ORCHESTRATING_CUTOVER.md).
4. Check `/api/tos/audit` and `/api/sandbox/probe` after restarting.
5. Verify `npm run hub -- --verify-chain` returns `valid: true`.

---

## 5. Upgrade and Rollback (Canonical v2, SQLite v3 Coordinator Context & v4 Guard Ledger Migration)

Before migrating legacy database records (`coder`, `council`, `pi-agent`, `github-copilot`) or upgrading SQLite to **Coordinator Context** schema `user_version = 3` (`worker_runs`, `provenance_ledger`, `review_rounds`), `HubStore` automatically creates an atomic `VACUUM INTO` snapshot at `data/agent-hub.sqlite.pre-canonical-<timestamp>-<id>.bak` (canonical record migration) or `data/agent-hub.sqlite.pre-v3-<timestamp>-<id>.bak` (v3 schema migration). Upgrading an existing v3 database to `user_version = 4` (`guard_events`, `guard_ledger_cursors`) writes `data/agent-hub.sqlite.pre-v4-<timestamp>-<id>.bak` first. The v4 tables are additive, so a v3 build still opens a v4 database; restoring the `.pre-v4` snapshot is needed only to remove them.

Upgrading a v4 database to `user_version = 5` (the tables of `src/core/execution/`, see [ADR-0011](adr/0011-execution-core.md)) writes `data/agent-hub.sqlite.pre-v5-<timestamp>-<id>.bak` first. These tables are additive too, so a v4 build still opens a v5 database. `user_version = 6` adds the table `consents` in the same way, with the snapshot `.pre-v6` (see [ADR-0013](adr/0013-every-entry-uses-the-execution-core.md)).

### Safe Rollback Procedure

1. Stop the running daemon and bridge processes:
   ```bash
   npm run hub -- --stop
   ```
2. Revert the code (and any updated configuration) to the previous revision, for example:
   ```bash
   git revert <commit-sha>
   ```
3. Restore the database from the pre-migration snapshot (`.pre-v6-...bak`, `.pre-v5-...bak`, `.pre-v4-...bak`, `.pre-v3-...bak` or `.pre-canonical-...bak`) and remove any WAL files from the newer version:
   ```bash
   rm -f data/agent-hub.sqlite-wal data/agent-hub.sqlite-shm
   cp data/agent-hub.sqlite.pre-v4-<timestamp>-<id>.bak data/agent-hub.sqlite  # or the .pre-v3 / .pre-canonical snapshot that matches the revision you revert to
   ```
4. Restart the daemon and reconnect Web UI / MCP / ACP clients.

### `apiVersion` Mismatch

If a client or CLI bridge reports an `apiVersion` mismatch against the running daemon, stop the old daemon with `npm run hub -- --stop` and re-run the command (the daemon will automatically start at the current version).
