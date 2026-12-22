# Hub reads the guard ledger; hooks never depend on the hub

Guard hooks in every harness (Claude Code, OpenCode, Antigravity, Pi, Copilot) already append one redacted JSON event per non-allow verdict or failed check to daily JSONL files outside the hub. We decided the hub ingests those files into its own SQLite store and serves read-only summaries, instead of having hooks call the hub. A hook runs on every tool call and must keep working when the daemon is stopped, restarting, or absent on a machine; a file append has no such dependency, and the hub can catch up later because the file is the source of truth.

## Decisions

- **Direction of dependency**: hooks write the **Guard Ledger**; the hub only reads it. The hub never writes, renames, or deletes ledger files and stores its read position in its own database (`guard_ledger_cursors`), never next to the ledger.
- **Cursor**: one row per daily file, holding the file identity (`dev:ino`) and the byte offset after the last complete line. A partial last line waits for the next ingest. A changed identity or a file shorter than the offset means rotation or truncation: the file is read again from the start, and the event ULID primary key makes that idempotent.
- **Validation**: lines that are not JSON or do not match the guard event schema v2 are counted per file and in the ingest report, never fatal. Lines of schema v1 (the first guard release, a strict subset of v2) are ingested like v2 and keep their version in `schema_v`; a line with any other `v` is counted as `unsupported`, apart from invalid lines. Lines with properties outside the schema count as invalid, so a hook that starts writing an unexpected field never gets it into the hub. `harness` is deliberately an open slug (`^[a-z][a-z0-9-]{0,39}$`) rather than the schema's enum, so a newly added harness is ingested before the hub is updated. A line longer than the read cap is counted invalid and skipped.
- **Redaction**: the guard redacts summaries before writing; the hub runs its own DLP rules again before storing, so the database never holds more than the summary endpoints show.
- **Schema v4**: `guard_events` and `guard_ledger_cursors` are new `STRICT` tables with `CHECK` constraints mirroring the event schema. The migration runs in one `BEGIN IMMEDIATE` transaction after a `VACUUM INTO` `.pre-v4` backup. Existing tables stay non-STRICT. A type audit of a copy of one live v3 database found no stored value that STRICT would reject, but conversion means rebuilding all 21 tables (including `events` with its hash chain and the FTS-linked `memories`), and STRICT turns today's silent type coercion in every existing write path into a runtime error. That trade belongs in its own migration with a write-path audit, not in the ingest slice.
- **Trigger**: ingest runs on demand, at the start of each `guard_ledger_summary` / `GET /api/guard/summary` call, bounded to 8 MiB per file per call. No background watcher until a consumer needs fresher data than the next read.

## Considered Options

- Hooks post events to the hub over HTTP or MCP. Rejected: it adds latency and a failure mode to every tool call, and events are lost whenever the daemon is down.
- The hub tails the files with a filesystem watcher. Deferred: on-demand ingest is cheaper and enough for summaries; a watcher can call the same function later.
- Store the cursor in a sidecar file in the ledger directory. Rejected: it makes the hub a writer of a directory it must only read.

## Consequences

- The ledger directory must be readable by the hub's user; a missing directory is a normal, empty result.
- Opening a v4 database with a v3 build works (the new tables are ignored, `user_version` stays 4), so rollback of code needs no database restore; restoring the `.pre-v4` snapshot only removes the guard tables.
- Later slices (quota bands, ratchet queue, `decide()`) read `guard_events`; they must not reach back into the ledger files.
