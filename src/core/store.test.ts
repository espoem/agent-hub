import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { HubStore, loadConfig } from './store';

test('HubStore circuit breaker opens on threshold and resets cleanly', () => {
	const s = new HubStore(':memory:');
	try {
		assert.equal(s.checkBreaker('claude-sub').status, 'closed');

		// First failure does not trip threshold=2
		const r1 = s.recordFailure('claude-sub', 'temporary error', {
			failureThreshold: 2,
			baseCooldownMs: 60_000,
			maxCooldownMs: 600_000,
		});
		assert.equal(r1.tripped, false);
		assert.equal(s.checkBreaker('claude-sub').allowed, true);

		// Second failure trips circuit to OPEN
		const r2 = s.recordFailure('claude-sub', '429 rate limit', {
			failureThreshold: 2,
			baseCooldownMs: 60_000,
			maxCooldownMs: 600_000,
		});
		assert.equal(r2.tripped, true);
		const br = s.checkBreaker('claude-sub');
		assert.equal(br.allowed, false);
		assert.equal(br.status, 'open');
		assert.ok((br.remainingSec ?? 0) > 0);

		// Reset restores CLOSED
		s.resetBreaker('claude-sub');
		assert.equal(s.checkBreaker('claude-sub').allowed, true);
		assert.equal(s.checkBreaker('claude-sub').status, 'closed');
	} finally {
		s.close();
	}
});

test('HubStore rolling quota accounting enforces maxCalls inside window', () => {
	const s = new HubStore(':memory:');
	try {
		const cfg = { maxCalls: 2, windowMinutes: 60 };
		assert.equal(s.checkQuota('opencode-go', cfg).allowed, true);

		s.recordTelemetry({ agentId: 'opencode-go', status: 'ok', durationMs: 250 });
		s.recordTelemetry({ agentId: 'opencode-go', status: 'error', durationMs: 120 });
		// Errors do not consume successful quota calls
		assert.equal(s.checkQuota('opencode-go', cfg).used, 1);
		assert.equal(s.checkQuota('opencode-go', cfg).allowed, true);

		s.recordTelemetry({ agentId: 'opencode-go', status: 'ok', durationMs: 300 });
		const q = s.checkQuota('opencode-go', cfg);
		assert.equal(q.used, 2);
		assert.equal(q.allowed, false);
	} finally {
		s.close();
	}
});

test('HubStore unified memory, unified event log, and cross-harness handoff capsule work end-to-end', () => {
	const s = new HubStore(':memory:');
	try {
		const received: string[] = [];
		const unsub = s.onEvent((e) => received.push(e.eventType));

		const mem = s.addMemory({
			scope: 'project',
			kind: 'decision',
			contextId: 'ctx-1',
			sourceHarness: 'claude-code',
			title: 'Use SolidJS 2.x',
			content: 'No React, fine-grained reactivity.',
			tags: ['ui', 'solidjs'],
			pinned: true,
		});

		assert.ok(mem.id.startsWith('mem_'));
		assert.ok(received.includes('memory.write'));

		s.appendUnifiedTurn('ctx-1', {
			role: 'user',
			content: 'Implementuj MCP App panel',
			harness: 'claude-code',
		});

		const capsule = s.createHandoffCapsule({
			contextId: 'ctx-1',
			fromHarness: 'claude-code',
			toHarness: 'opencode',
			reason: 'Claude Code 5h limit reached',
		});

		assert.equal(capsule.fromHarness, 'claude-code');
		assert.equal(capsule.toHarness, 'opencode');
		assert.equal(capsule.memoryCount, 1);
		assert.equal(capsule.recentTurns, 1);
		assert.ok(capsule.promptEnvelope.includes('Use SolidJS 2.x'));
		assert.ok(received.includes('harness.handoff'));

		const events = s.queryEvents({ contextId: 'ctx-1' });
		assert.ok(events.length >= 2);

		unsub();
	} finally {
		s.close();
	}
});

test('loadConfig throws on legacy roles/agents keys and missing backends; roleProfiles come from the catalog', () => {
	const dir = mkdtempSync(join(tmpdir(), 'ahub-store-cfg-'));
	try {
		const legacyPath = join(dir, 'legacy.json');
		writeFileSync(
			legacyPath,
			JSON.stringify({
				agents: { 'claude-sub': { type: 'cli' } },
				roles: { coder: { agents: ['claude-sub'] } },
			}),
			'utf8',
		);
		assert.throws(() => loadConfig(legacyPath), /legacy keys|roles|agents/i);

		const missingProfilesPath = join(dir, 'missing-profiles.json');
		writeFileSync(missingProfilesPath, JSON.stringify({ backends: {} }), 'utf8');
		// ADR-0007: role profiles are catalog-sourced, so a config without a
		// "roleProfiles" key loads the catalog profiles (operator overrides only).
		const catalogSourced = loadConfig(missingProfilesPath);
		assert.ok(catalogSourced.roleProfiles.implementer);
		assert.equal(catalogSourced.roleProfiles.implementer?.modelTier, 'standard');

		const missingBackendsPath = join(dir, 'missing-backends.json');
		writeFileSync(missingBackendsPath, JSON.stringify({ roleProfiles: {} }), 'utf8');
		assert.throws(() => loadConfig(missingBackendsPath), /backends/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('HubStore migrates legacy coder/council/pi-agent/github-copilot rows idempotently on startup', () => {
	const dir = mkdtempSync(join(tmpdir(), 'ahub-store-mig-'));
	const dbPath = join(dir, 'legacy.sqlite');
	try {
		const rawDb = new DatabaseSync(dbPath);
		rawDb.exec(`
      CREATE TABLE routing_policies (id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, priority INTEGER NOT NULL DEFAULT 100, rule_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE scheduled_jobs (id TEXT PRIMARY KEY, name TEXT NOT NULL, trigger_type TEXT NOT NULL, cron_expr TEXT, git_hook TEXT, role TEXT NOT NULL, prompt TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, last_run_at TEXT, next_run_at TEXT, last_status TEXT NOT NULL DEFAULT 'idle', last_output TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL);
      CREATE TABLE finops_budgets (harness TEXT PRIMARY KEY, daily_limit_usd REAL NOT NULL DEFAULT 5.0, weekly_limit_usd REAL NOT NULL DEFAULT 25.0, soft_warn_ratio REAL NOT NULL DEFAULT 0.8, hard_fallback_to_free INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL);
      CREATE TABLE breakers (key TEXT PRIMARY KEY, failures INTEGER NOT NULL DEFAULT 0, trips INTEGER NOT NULL DEFAULT 0, open_until INTEGER NOT NULL DEFAULT 0, last_error TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL);
      CREATE TABLE sessions (context_id TEXT NOT NULL, agent_id TEXT NOT NULL, native_session_id TEXT, last_harness TEXT, history_json TEXT NOT NULL DEFAULT '[]', updated_at INTEGER NOT NULL, PRIMARY KEY (context_id, agent_id));
      CREATE TABLE tasks (id TEXT PRIMARY KEY, context_id TEXT NOT NULL, state TEXT NOT NULL, role TEXT, source_harness TEXT NOT NULL DEFAULT 'ui', handled_by TEXT, output_text TEXT NOT NULL DEFAULT '', diff_text TEXT NOT NULL DEFAULT '', status_text TEXT NOT NULL DEFAULT '', pending_json TEXT, history_json TEXT NOT NULL DEFAULT '[]', updated_at TEXT NOT NULL);
      CREATE TABLE federation_peers (id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL, roles_json TEXT NOT NULL DEFAULT '[]', auth_mode TEXT NOT NULL DEFAULT 'none', auth_env_var TEXT, enabled INTEGER NOT NULL DEFAULT 1, timeout_ms INTEGER NOT NULL DEFAULT 12000, last_health_status TEXT NOT NULL DEFAULT 'unknown', last_latency_ms INTEGER, last_agent_card_name TEXT, last_checked_at TEXT, last_error TEXT, updated_at TEXT NOT NULL);

      INSERT INTO routing_policies VALUES ('pol-1', 'Core', 1, 10, '{"id":"pol-1","name":"Core","enabled":true,"priority":10,"targetRole":"coder","reason":"r"}', '2026-01-01T00:00:00Z');
      INSERT INTO routing_policies VALUES ('pol-2', 'Sec', 1, 5, '{"id":"pol-2","name":"Sec","enabled":true,"priority":5,"targetRole":"council","reason":"r"}', '2026-01-01T00:00:00Z');
      INSERT INTO scheduled_jobs VALUES ('job-1', 'Prepush', 'git-hook', NULL, 'pre-push', 'council', 'Review', 1, NULL, NULL, 'idle', '', '2026-01-01T00:00:00Z');
      INSERT INTO finops_budgets VALUES ('pi-agent', 5.0, 25.0, 0.8, 1, '2026-01-01T00:00:00Z');
      INSERT INTO finops_budgets VALUES ('github-copilot', 5.0, 25.0, 0.8, 1, '2026-01-01T00:00:00Z');
      INSERT INTO breakers VALUES ('pi-agent', 2, 1, 999999, '403', 1000);
      INSERT INTO sessions VALUES ('ctx-1', 'github-copilot', NULL, NULL, '[]', 1000);
      INSERT INTO tasks VALUES ('task-1', 'ctx-1', 'completed', 'coder', 'pi-agent', NULL, '', '', '', NULL, '[]', '2026-01-01T00:00:00Z');
      INSERT INTO federation_peers VALUES ('peer-1', 'Peer', 'http://127.0.0.1:4444', '["coder","council","scout"]', 'none', NULL, 1, 12000, 'unknown', NULL, NULL, NULL, NULL, '2026-01-01T00:00:00Z');
    `);
		rawDb.close();

		const s1 = new HubStore(dbPath);
		const userVersion = s1.db.prepare('PRAGMA user_version').get() as { user_version: number };
		assert.equal(userVersion.user_version, 6);
		const backupPath = s1.lastMigrationBackupPath;
		assert.ok(backupPath !== null);
		assert.ok(backupPath.includes('.pre-canonical-') && existsSync(backupPath));

		// Pre-migration snapshot preserves legacy rows intact for rollback
		const bakDb = new DatabaseSync(backupPath);
		const bakJob = bakDb.prepare("SELECT role FROM scheduled_jobs WHERE id = 'job-1'").get() as {
			role: string;
		};
		assert.equal(bakJob.role, 'council');
		bakDb.close();

		const policies = s1.listRoutingPolicies();
		assert.equal(policies.find((p) => p.id === 'pol-1')?.targetRole, 'implementer');
		assert.equal(policies.find((p) => p.id === 'pol-2')?.targetRole, 'reviewer');
		assert.equal(s1.getScheduledJob('job-1')?.role, 'reviewer');
		assert.ok(s1.db.prepare("SELECT * FROM finops_budgets WHERE harness = 'pi'").get());
		assert.ok(s1.db.prepare("SELECT * FROM finops_budgets WHERE harness = 'copilot'").get());
		assert.ok(s1.db.prepare("SELECT * FROM breakers WHERE key = 'pi'").get());
		assert.ok(s1.db.prepare("SELECT * FROM sessions WHERE agent_id = 'copilot'").get());
		const taskRow = s1.db
			.prepare("SELECT role, source_harness FROM tasks WHERE id = 'task-1'")
			.get() as {
			role: string;
			source_harness: string;
		};
		assert.equal(taskRow.role, 'implementer');
		assert.equal(taskRow.source_harness, 'pi');
		const peerRow = s1.db
			.prepare("SELECT roles_json FROM federation_peers WHERE id = 'peer-1'")
			.get() as {
			roles_json: string;
		};
		assert.deepEqual(JSON.parse(peerRow.roles_json), ['implementer', 'reviewer', 'scout']);
		s1.close();

		// Second startup is idempotent and does not create a second backup
		const s2 = new HubStore(dbPath);
		assert.equal(s2.listRoutingPolicies().find((p) => p.id === 'pol-1')?.targetRole, 'implementer');
		assert.equal(s2.lastMigrationBackupPath, null);
		s2.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('loadConfig reads a config again after another file took its place', () => {
	const dir = mkdtempSync(join(tmpdir(), 'hub-config-'));
	try {
		const path = join(dir, 'agents.json');
		const write = (file: string, timeoutMs: number) =>
			writeFileSync(file, JSON.stringify({ defaults: { timeoutMs }, backends: {} }));
		write(path, 1000);
		const first = loadConfig(path);
		assert.equal(first.defaults.timeoutMs, 1000);
		assert.equal(loadConfig(path), first);

		write(`${path}.new`, 20_000);
		renameSync(`${path}.new`, path);
		assert.equal(loadConfig(path).defaults.timeoutMs, 20_000);
		rmSync(path);
		assert.throws(() => loadConfig(path), { code: 'ENOENT' });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('A memory goes stale when its file changes, in a clone and in a worktree', () => {
	const dir = mkdtempSync(join(tmpdir(), 'hub-stale-'));
	const s = new HubStore(':memory:');
	try {
		const clone = join(dir, 'clone');
		const worktree = join(dir, 'worktree');
		const git = (cwd: string, ...args: string[]) =>
			execFileSync(
				'git',
				[
					'-c',
					'user.name=t',
					'-c',
					'user.email=t@example.com',
					'-c',
					'core.fsmonitor=false',
					...args,
				],
				{ cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
			).trim();
		const commit = (cwd: string, text: string): string => {
			writeFileSync(join(cwd, 'a.txt'), text);
			git(cwd, 'add', 'a.txt');
			git(cwd, 'commit', '--no-gpg-sign', '-qm', text);
			return git(cwd, 'rev-parse', 'HEAD');
		};
		git(dir, 'init', '-q', clone);
		const base = commit(clone, 'one');
		git(clone, 'worktree', 'add', '-q', '-b', 'other', worktree);

		const { id } = s.addMemory({
			sourceHarness: 'claude-code',
			title: 'About a.txt',
			content: 'It says one.',
			boundFiles: ['a.txt'],
			boundCommit: base,
		});
		assert.deepEqual(s.detectStaleMemories(clone).staleIds, []);
		assert.deepEqual(s.detectStaleMemories(worktree).staleIds, []);

		commit(worktree, 'two');
		assert.deepEqual(s.detectStaleMemories(clone).staleIds, []);
		assert.deepEqual(s.detectStaleMemories(worktree).staleIds, [id]);
	} finally {
		s.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
