import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createAgentHubMcpServer } from '../transports/mcpServer';
import {
	buildContextEnvelope,
	ContextFirewallViolationError,
	distillSummary,
	prepareBlindEvalEnvelope,
	scrubUnifiedDiffHeaders,
} from './contextFirewall';
import { HubStore, loadConfig, store as singletonStore } from './store';
import { dispatchAndPersistTask } from './taskService';
import type { HubConfig } from './types';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'ahub-ctx-test-'): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

const SIMULATOR_CFG: HubConfig = {
	defaults: {
		timeoutMs: 10_000,
		failureThreshold: 2,
		baseCooldownMs: 30_000,
		maxCooldownMs: 120_000,
		maxDepth: 2,
		defaultRole: 'implementer',
		maxHistoryMessages: 20,
		preHandoffThreshold: 0.85,
		autoHandoffOnFallback: true,
		dlpEnabled: true,
		scoutCacheTtlSec: 300,
	},
	backends: {
		'claude-sub': {
			type: 'cli',
			place: { read: 'host', write: 'vm' },
			harness: 'claude-code',
			layer: 'subscription',
			description: 'Simulated primary CLI backend',
			cmd: 'claude',
			models: ['claude-opus-5-5'],
			estimatedCostPerCallUsd: 0.01,
		},
		'local-simulator': {
			type: 'simulator',
			harness: 'hub-simulator',
			layer: 'simulator',
			description: 'Deterministic simulator fallback',
			models: ['hub-simulator'],
		},
	},
	roleProfiles: {
		implementer: {
			strategy: 'fallback',
			roleType: 'implementer',
			modelTier: 'standard',
			effort: 'medium',
			requireApproval: false,
			backends: ['claude-sub', 'local-simulator'],
		},
		scout: {
			strategy: 'fallback',
			roleType: 'scout',
			modelTier: 'cheap',
			effort: 'low',
			readOnly: true,
			backends: ['local-simulator'],
		},
	},
};

describe('Issue #2 — Isolated Coordinator Context, Provenance Ledger & Context Firewall', () => {
	it('migrates SQLite v2 DB to v3 with .pre-v3 backup, keeps user_version=3 across transactions, and enforces DLP + 256KB cap + retention', () => {
		const dir = makeTempDir();
		const dbPath = join(dir, 'v2.sqlite');

		const legacyDb = new DatabaseSync(dbPath);
		legacyDb.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA user_version = 2;
      CREATE TABLE breakers (key TEXT PRIMARY KEY, failures INTEGER NOT NULL DEFAULT 0, trips INTEGER NOT NULL DEFAULT 0, open_until INTEGER NOT NULL DEFAULT 0, last_error TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL);
      CREATE TABLE telemetry (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, role TEXT, strategy TEXT, agent_id TEXT NOT NULL, model TEXT, status TEXT NOT NULL, ttft_ms INTEGER, duration_ms INTEGER NOT NULL, hops INTEGER NOT NULL DEFAULT 0, error TEXT, created_at INTEGER NOT NULL);
      CREATE TABLE sessions (context_id TEXT NOT NULL, agent_id TEXT NOT NULL, native_session_id TEXT, last_harness TEXT, history_json TEXT NOT NULL DEFAULT '[]', updated_at INTEGER NOT NULL, PRIMARY KEY (context_id, agent_id));
      CREATE TABLE tasks (id TEXT PRIMARY KEY, context_id TEXT NOT NULL, state TEXT NOT NULL, role TEXT, source_harness TEXT NOT NULL DEFAULT 'ui', handled_by TEXT, output_text TEXT NOT NULL DEFAULT '', diff_text TEXT NOT NULL DEFAULT '', status_text TEXT NOT NULL DEFAULT '', pending_json TEXT, history_json TEXT NOT NULL DEFAULT '[]', updated_at TEXT NOT NULL);
      CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL, trace_id TEXT NOT NULL, task_id TEXT, context_id TEXT, harness TEXT NOT NULL, agent_id TEXT, event_type TEXT NOT NULL, severity TEXT NOT NULL DEFAULT 'info', message TEXT NOT NULL, duration_ms INTEGER, metadata_json TEXT NOT NULL DEFAULT '{}', prev_hash TEXT NOT NULL DEFAULT '', event_hash TEXT NOT NULL DEFAULT '', dlp_redactions INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE memories (id TEXT PRIMARY KEY, scope TEXT NOT NULL DEFAULT 'project', kind TEXT NOT NULL DEFAULT 'fact', context_id TEXT, source_harness TEXT NOT NULL, source_agent TEXT, title TEXT NOT NULL, content TEXT NOT NULL, tags_json TEXT NOT NULL DEFAULT '[]', pinned INTEGER NOT NULL DEFAULT 0, confidence REAL NOT NULL DEFAULT 0.9, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE handoffs (id TEXT PRIMARY KEY, context_id TEXT NOT NULL, from_harness TEXT NOT NULL, to_harness TEXT NOT NULL, reason TEXT NOT NULL, summary TEXT NOT NULL, memory_count INTEGER NOT NULL DEFAULT 0, recent_turns INTEGER NOT NULL DEFAULT 0, prompt_envelope TEXT NOT NULL, compacted INTEGER NOT NULL DEFAULT 0, saved_tokens_percent INTEGER NOT NULL DEFAULT 0, estimated_tokens INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
      CREATE TABLE finops_budgets (harness TEXT PRIMARY KEY, daily_limit_usd REAL NOT NULL DEFAULT 5.0, weekly_limit_usd REAL NOT NULL DEFAULT 25.0, soft_warn_ratio REAL NOT NULL DEFAULT 0.8, hard_fallback_to_free INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL);
      CREATE TABLE scout_cache (cache_key TEXT PRIMARY KEY, repo_hash TEXT NOT NULL, prompt_norm TEXT NOT NULL, response_text TEXT NOT NULL, handled_by TEXT NOT NULL, hits INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
      CREATE VIRTUAL TABLE memories_fts USING fts5(memory_id UNINDEXED, title, content, tags);
      CREATE TABLE checkpoints (id TEXT PRIMARY KEY, context_id TEXT NOT NULL, source_harness TEXT NOT NULL, event_cursor_id INTEGER NOT NULL DEFAULT 0, memory_snapshot_json TEXT NOT NULL DEFAULT '[]', git_patch TEXT NOT NULL DEFAULT '', changed_files_json TEXT NOT NULL DEFAULT '[]', git_head TEXT, note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
      CREATE TABLE routing_policies (id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, priority INTEGER NOT NULL DEFAULT 100, rule_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE scheduled_jobs (id TEXT PRIMARY KEY, name TEXT NOT NULL, trigger_type TEXT NOT NULL, cron_expr TEXT, git_hook TEXT, role TEXT NOT NULL, prompt TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, last_run_at TEXT, next_run_at TEXT, last_status TEXT NOT NULL DEFAULT 'idle', last_output TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL);
      CREATE TABLE benchmarks (id TEXT PRIMARY KEY, prompt TEXT NOT NULL, context_id TEXT NOT NULL, isolate INTEGER NOT NULL DEFAULT 0, result_json TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE sandbox_config (id TEXT PRIMARY KEY, config_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE hub_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE dag_runs (id TEXT PRIMARY KEY, objective TEXT NOT NULL, context_id TEXT NOT NULL, status TEXT NOT NULL, result_json TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE federation_peers (id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL, roles_json TEXT NOT NULL DEFAULT '[]', auth_mode TEXT NOT NULL DEFAULT 'none', auth_env_var TEXT, enabled INTEGER NOT NULL DEFAULT 1, timeout_ms INTEGER NOT NULL DEFAULT 12000, last_health_status TEXT NOT NULL DEFAULT 'unknown', last_latency_ms INTEGER, last_agent_card_name TEXT, last_checked_at TEXT, last_error TEXT, updated_at TEXT NOT NULL);
      CREATE TABLE runtime_catalog_cache (runtime_id TEXT PRIMARY KEY, models_json TEXT NOT NULL, entries_json TEXT NOT NULL DEFAULT '[]', fetched_at TEXT NOT NULL, ttl_ms INTEGER NOT NULL, source TEXT NOT NULL DEFAULT 'cli');
    `);
		legacyDb.close();

		const store = new HubStore(dbPath);
		const versionRow = store.db.prepare('PRAGMA user_version').get() as { user_version: number };
		assert.equal(versionRow.user_version, 6);
		assert.ok(
			store.lastMigrationBackupPath
				&& store.lastMigrationBackupPath.includes('.pre-v3-')
				&& existsSync(store.lastMigrationBackupPath),
			'Upgrading from v2 must create a .pre-v3 SQLite backup',
		);

		// Verify runInTransaction does not regress PRAGMA user_version back to 2
		store.runInTransaction(() => {
			store.addMemory({
				title: 'V3 transaction check',
				content: 'Ensures user_version stays at 3 after transaction commit',
				scope: 'project',
				kind: 'decision',
				sourceHarness: 'ui',
			});
		});
		const afterTxVersion = store.db.prepare('PRAGMA user_version').get() as {
			user_version: number;
		};
		assert.equal(afterTxVersion.user_version, 6);

		// Verify DLP redaction & 256 KB head+tail cap on worker_runs
		const secretToken = 'sk-proj-secret1234567890abcdef123456';
		const largeBody = `${'A'.repeat(160_000)}\nMID_MARKER\n${'Z'.repeat(160_000)} ${secretToken}`;
		const run1 = store.recordWorkerRun({
			taskId: 't-cap-1',
			contextId: 'ctx-cap',
			agentId: 'claude-sub',
			status: 'completed',
			prompt: `Analyze ${secretToken}`,
			stdout: largeBody,
			stderr: `warn ${secretToken}`,
		});
		assert.ok(!run1.prompt.includes(secretToken));
		assert.ok(!run1.stdout.includes(secretToken));
		assert.ok(!run1.stderr.includes(secretToken));
		assert.equal(run1.stdoutTruncated, true);
		assert.ok(Buffer.byteLength(run1.stdout, 'utf8') <= 256 * 1024 + 64);
		assert.ok(run1.stdout.includes('...[truncated '));
		assert.ok(run1.dlpRedactions >= 3);

		store.recordProvenance({
			workerRunId: run1.id,
			taskId: 't-cap-1',
			model: 'claude-opus-5-5',
			family: 'anthropic',
			tier: 'capable',
			effort: 'medium',
			runtime: 'claude-code',
			harness: 'claude-code',
			agentId: 'claude-sub',
		});
		const run2 = store.recordWorkerRun({
			taskId: 't-cap-2',
			contextId: 'ctx-cap',
			agentId: 'local-simulator',
			status: 'completed',
			prompt: 'second',
		});
		const run3 = store.recordWorkerRun({
			taskId: 't-cap-3',
			contextId: 'ctx-cap',
			agentId: 'local-simulator',
			status: 'completed',
			prompt: 'third',
		});

		const pruned = store.pruneWorkerRuns({ maxRuns: 2, maxAgeDays: 30 });
		assert.equal(pruned.deletedRuns, 1);
		assert.equal(pruned.deletedProvenance, 1);
		assert.equal(store.listWorkerRuns({ limit: 10 }).length, 2);
		assert.ok(store.listWorkerRuns({ runId: run1.id }).length === 0);
		assert.ok(store.listWorkerRuns({ runId: run2.id }).length === 1);
		assert.ok(store.listWorkerRuns({ runId: run3.id }).length === 1);

		store.close();
	});

	it('enforces buildContextEnvelope allowlists, code-safe diff-header scrubbing, and fail-closed blind_eval invariants', () => {
		// minimal_handoff drops extra non-allowlisted fields
		const minEnv = buildContextEnvelope({
			contextMode: 'minimal_handoff',
			goal: '[handled by: claude-sub]\nImplement parser',
			constraints: ['No breaking exports'],
			targetFiles: ['src/core/parser.ts'],
			rawTranscript: 'NOISY LOG',
			authorModel: 'claude-opus-5-5',
		} as never);
		assert.ok(minEnv.audit.strippedFields.includes('rawTranscript'));
		assert.ok(minEnv.audit.strippedFields.includes('authorModel'));
		assert.ok(!minEnv.renderedPrompt.includes('NOISY LOG'));
		assert.ok(!minEnv.renderedPrompt.includes('[handled by:'));

		// decision_context preserves settled decisions/constraints while stripping raw turns
		const decEnv = buildContextEnvelope({
			contextMode: 'decision_context',
			goal: 'Wire boundary firewall',
			constraints: ['Structured MCP I/O'],
			targetFiles: ['src/core/contextFirewall.ts'],
			settledDecisions: [
				{
					id: 'dec-1',
					title: 'ADR-0001 Boundary',
					content: 'Keep worker transcripts in SQLite',
					kind: 'decision',
				},
			],
			boundaries: ['Zero raw diff in root MCP'],
			rawTurns: ['noisy user/assistant chatter'],
		} as never);
		assert.ok(decEnv.audit.strippedFields.includes('rawTurns'));
		assert.ok(decEnv.renderedPrompt.includes('ADR-0001 Boundary'));
		assert.ok(!decEnv.renderedPrompt.includes('noisy user/assistant chatter'));

		// independent_review strips patch headers/trailers OUTSIDE hunks while keeping model names INSIDE @@ code hunks intact
		const dirtyPatch = [
			'From 0123456789abcdef Mon Sep 17 00:00:00 2001',
			'From: Alice <alice@example.com>',
			'Date: Sun, 6 Dec 2026 20:00:00 +0100',
			'Subject: [PATCH] update config',
			'Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>',
			'',
			'diff --git a/src/core/orchestrationConfig.ts b/src/core/orchestrationConfig.ts',
			'--- a/src/core/orchestrationConfig.ts',
			'+++ b/src/core/orchestrationConfig.ts',
			'@@ -10,2 +10,3 @@',
			" const primary = 'gemini-4-neon';",
			"+const secondary = 'claude-opus-5-5';",
		].join('\n');

		const scrubbed = scrubUnifiedDiffHeaders(dirtyPatch);
		assert.ok(!scrubbed.scrubbedDiff.includes('Co-Authored-By:'));
		assert.ok(!scrubbed.scrubbedDiff.includes('From: Alice'));
		assert.ok(scrubbed.scrubbedDiff.includes("+const secondary = 'claude-opus-5-5';"));

		const revEnv = buildContextEnvelope({
			contextMode: 'independent_review',
			spec: 'Verify config refactor matches ADR-0001',
			diffText: dirtyPatch,
			artifactPaths: ['src/core/orchestrationConfig.ts'],
			verificationEvidence: [
				{ check: 'test', status: 'passed', exitCode: 0, summary: '99 passed' },
			],
			authorModel: 'gemini-4-neon',
			authorFamily: 'google',
			gitLog: 'secret author commit log',
		} as never);
		assert.equal(revEnv.audit.leakCheckPassed, true);
		assert.ok(!revEnv.renderedPrompt.includes('secret author commit log'));
		assert.ok(!revEnv.renderedPrompt.includes('From: Alice'));
		assert.ok(
			revEnv.renderedPrompt.includes("+const secondary = 'claude-opus-5-5';"),
			'Diff hunk source lines referencing models must remain uncorrupted',
		);

		// Fail-closed if provenance or raw banner leaks into non-diff spec or evidence (even without forbiddenProvenance)
		assert.throws(
			() =>
				buildContextEnvelope({
					contextMode: 'independent_review',
					spec: 'Review output generated by claude-opus-5-5 [fallback log: a -> b]',
					diffText: dirtyPatch,
					artifactPaths: [],
					verificationEvidence: [],
					forbiddenProvenance: ['claude-opus-5-5'],
				}),
			ContextFirewallViolationError,
		);
		assert.throws(
			() =>
				buildContextEnvelope({
					contextMode: 'independent_review',
					spec: '[handled by: claude-sub]\nReview diff cleanly',
					diffText: dirtyPatch,
					artifactPaths: [],
					verificationEvidence: [],
				}),
			ContextFirewallViolationError,
		);

		// blind_eval rejects < 2 candidates or empty rubric, and separates anonymizationMap
		assert.throws(
			() =>
				prepareBlindEvalEnvelope({
					contextMode: 'blind_eval',
					spec: 'Compare solutions',
					rubric: [{ criterion: 'Correctness', description: 'Passes tests' }],
					candidates: [
						{
							workerRunId: 'run-only-1',
							diffText: '',
							artifactPaths: [],
							verificationEvidence: [],
						},
					],
				}),
			ContextFirewallViolationError,
		);
		assert.throws(
			() =>
				prepareBlindEvalEnvelope({
					contextMode: 'blind_eval',
					spec: 'Compare solutions',
					rubric: [],
					candidates: [
						{ workerRunId: 'run-a', diffText: '', artifactPaths: [], verificationEvidence: [] },
						{ workerRunId: 'run-b', diffText: '', artifactPaths: [], verificationEvidence: [] },
					],
				}),
			ContextFirewallViolationError,
		);

		const prepared = prepareBlindEvalEnvelope({
			contextMode: 'blind_eval',
			spec: 'Pick best diff',
			rubric: [{ criterion: 'Simplicity', weight: 1, description: 'Clean code' }],
			candidates: [
				{
					workerRunId: 'run-secret-id-1',
					diffText: dirtyPatch,
					artifactPaths: ['a.ts'],
					verificationEvidence: [{ check: 'test', status: 'passed', exitCode: 0, summary: 'ok' }],
				},
				{
					workerRunId: 'run-secret-id-2',
					diffText: 'diff --git a/b.ts b/b.ts\n--- a/b.ts\n+++ b/b.ts\n@@ -1 +1 @@\n-old\n+new',
					artifactPaths: ['b.ts'],
					verificationEvidence: [{ check: 'test', status: 'passed', exitCode: 0, summary: 'ok' }],
				},
			],
		});
		assert.deepEqual(Object.keys(prepared.anonymizationMap).toSorted(), [
			'Candidate-A',
			'Candidate-B',
		]);
		assert.deepEqual(Object.values(prepared.anonymizationMap).toSorted(), [
			'run-secret-id-1',
			'run-secret-id-2',
		]);
		assert.ok(!prepared.envelope.renderedPrompt.includes('run-secret-id-1'));
		assert.ok(!prepared.envelope.renderedPrompt.includes('run-secret-id-2'));

		// Deterministic summary distillation caps at 1200 chars and strips diff blocks
		const noisy = `[handled by: x]\n\n### Summary\nClean conclusion.\n\n\`\`\`diff\n+hidden diff\n\`\`\`\n${'x'.repeat(1500)}`;
		const distilled = distillSummary(noisy, 120);
		assert.equal(distilled.truncated, true);
		assert.ok(distilled.summary.startsWith('Clean conclusion.'));
		assert.ok(!distilled.summary.includes('+hidden diff'));
		assert.ok(!distilled.summary.includes('[handled by:'));
	});

	it('strips provenance banners from runner.ts output and persists fallback hops into worker_runs and provenance_ledger', async () => {
		const dir = makeTempDir();
		const store = new HubStore(join(dir, 'runner.sqlite'));
		try {
			const out = await dispatchAndPersistTask(store, SIMULATOR_CFG, {
				role: 'implementer',
				prompt: 'Solve cleanly without banner noise',
				contextId: 'ctx-runner-clean',
				sourceHarness: 'mcp',
				simulateLimitPrimary: true,
			});

			assert.equal(out.ok, true);
			assert.ok(!out.result.text.includes('[handled by:'));
			assert.ok(!out.result.text.includes('[fallback log:'));
			assert.ok(!out.task.outputText.includes('[handled by:'));
			assert.ok((out.result.fallbackTrace?.length ?? 0) >= 1);

			const runs = store.listWorkerRuns({ taskId: out.task.id });
			assert.ok(runs.length >= 2, 'Expected both failed simulated hop and fallback simulator hop');
			assert.equal(runs[0]?.status, 'failed');
			assert.equal(runs[runs.length - 1]?.status, 'completed');

			const prov = store.listProvenance({ taskId: out.task.id });
			assert.equal(prov.length, runs.length);
			assert.equal(prov[0]?.family, 'anthropic');
			assert.equal(prov[0]?.model, 'claude-opus-5-5');
			assert.equal(prov[prov.length - 1]?.agentId, 'local-simulator');
			assert.ok(
				(prov[prov.length - 1]?.fallbackChain.length ?? 0) >= 1,
				'Final fallback hop must record prior failed hop trace in provenance_ledger',
			);

			assert.equal(out.envelope.kind, 'compact_result');
			assert.equal(out.envelope.taskId, out.task.id);
		} finally {
			store.close();
		}
	});

	it('serves structured JSON envelopes on root MCP tools and locks active blind-round provenance on task_inspect', async () => {
		const dir = makeTempDir();
		const prevDbEnv = process.env.AGENT_HUB_DB;
		const prevCfgEnv = process.env.AGENT_HUB_CONFIG;
		const cfgPath = join(dir, 'agents.json');
		writeFileSync(
			cfgPath,
			JSON.stringify({
				defaults: SIMULATOR_CFG.defaults,
				backends: {
					'local-simulator': SIMULATOR_CFG.backends['local-simulator'],
				},
				roleProfiles: {
					implementer: { ...SIMULATOR_CFG.roleProfiles.implementer, backends: ['local-simulator'] },
					verifier: { ...SIMULATOR_CFG.roleProfiles.verifier, backends: ['local-simulator'] },
					architect: { strategy: 'fallback', backends: ['local-simulator'], readOnly: true },
					scout: { ...SIMULATOR_CFG.roleProfiles.scout, backends: ['local-simulator'] },
					planner: { strategy: 'fallback', backends: ['local-simulator'] },
					integrator: { strategy: 'fallback', backends: ['local-simulator'] },
				},
			}),
			'utf8',
		);
		process.env.AGENT_HUB_DB = join(dir, 'mcp-ctx.sqlite');
		process.env.AGENT_HUB_CONFIG = cfgPath;
		singletonStore.close();

		const server = createAgentHubMcpServer('http://localhost:3000');
		const client = new Client({ name: 'ctx-test-client', version: '1.0.0' });
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

		await server.connect(serverTransport);
		await client.connect(clientTransport);

		try {
			const delegateRes = await client.callTool({
				name: 'delegate_role',
				arguments: {
					role: 'scout',
					prompt: 'Inspect architecture silently',
					constraints: ['Keep output compact'],
					context_mode: 'minimal_handoff',
					route: 'ephemeral',
				},
			});
			assert.equal(Boolean(delegateRes.isError), false);
			const sc = delegateRes.structuredContent as Record<string, unknown> | undefined;
			assert.ok(sc, 'delegate_role must return structuredContent');
			assert.equal(sc.kind, 'compact_result');
			assert.equal(typeof sc.taskId, 'string');
			assert.ok(!String(sc.summary).includes('[handled by:'));
			assert.ok(Array.isArray(sc.artifactRefs));

			const taskId = String(sc.taskId);

			// Also verify delegate_agent, dag_execute, hub_status, session_handoff, task_list
			const direct = { agent: 'local-simulator', prompt: 'Direct simulator run' };
			const noRole = await client.callTool({ name: 'delegate_agent', arguments: direct });
			assert.equal(noRole.isError, true, 'the hub does not guess whether the agent may write');
			const agentRes = await client.callTool({
				name: 'delegate_agent',
				arguments: { ...direct, role: 'scout' },
			});
			assert.equal(
				(agentRes.structuredContent as Record<string, unknown> | undefined)?.kind,
				'compact_result',
			);

			const dagRes = await client.callTool({
				name: 'dag_execute',
				arguments: { objective: 'Build modular context isolation feature' },
			});
			const dagSc = dagRes.structuredContent as Record<string, unknown> | undefined;
			assert.equal(dagSc?.kind, 'compact_result');
			assert.equal(dagSc?.route, 'durable');

			const statusRes = await client.callTool({ name: 'hub_status', arguments: {} });
			const statusSc = statusRes.structuredContent as Record<string, unknown> | undefined;
			assert.ok(Array.isArray(statusSc?.roleProfiles));
			assert.ok(
				typeof (statusSc?.counts as Record<string, unknown> | undefined)?.workerRuns === 'number',
			);

			const handoffRes = await client.callTool({
				name: 'session_handoff',
				arguments: {
					context_id: String(sc.contextId),
					from_harness: 'claude-code',
					to_harness: 'antigravity',
				},
			});
			assert.equal(
				(handoffRes.structuredContent as Record<string, unknown> | undefined)?.fromHarness,
				'claude-code',
			);

			const listRes = await client.callTool({ name: 'task_list', arguments: { limit: 10 } });
			const listSc = listRes.structuredContent as { tasks?: Array<{ taskId: string }> } | undefined;
			assert.ok(listSc?.tasks?.some((t) => t.taskId === taskId));

			// Default task_inspect hides heavy runs/diff/provenance/reviews
			const minimalInspect = await client.callTool({
				name: 'task_inspect',
				arguments: { task_id: taskId },
			});
			const minSc = minimalInspect.structuredContent as Record<string, unknown>;
			assert.equal(minSc.taskId, taskId);
			assert.equal(minSc.runs, undefined);
			assert.equal(minSc.diff, undefined);
			assert.equal(minSc.provenance, undefined);

			// Paged transcript inspect respects limit/offset
			const transcriptInspect = await client.callTool({
				name: 'task_inspect',
				arguments: {
					task_id: taskId,
					include_transcript: true,
					transcript_offset: 0,
					transcript_limit: 256,
				},
			});
			const trRuns = (
				transcriptInspect.structuredContent as { runs?: Array<{ transcript?: { limit: number } }> }
			).runs;
			assert.ok(trRuns && trRuns.length >= 1);
			assert.equal(trRuns[0]?.transcript?.limit, 256);

			// Active in_progress blind review locks provenance & anonymizationMap on MCP, while operator sees full data
			const runsForTask = singletonStore.listWorkerRuns({ taskId });
			const round = singletonStore.createReviewRound({
				taskId,
				roundIndex: 1,
				pattern: 'blind_eval',
				status: 'in_progress',
				anonymizationMap: { 'Candidate-A': runsForTask[0]!.id },
			});

			const lockedMcpInspect = await client.callTool({
				name: 'task_inspect',
				arguments: {
					task_id: taskId,
					include_runs: true,
					include_provenance: true,
					include_reviews: true,
				},
			});
			const lockedSc = lockedMcpInspect.structuredContent as {
				blindReviewActive: boolean;
				provenanceRedacted: boolean;
				runs: Array<{ agentId: string }>;
				provenance: unknown[];
				reviews: Array<{ anonymizationMap: unknown }>;
			};
			assert.equal(lockedSc.blindReviewActive, true);
			assert.equal(lockedSc.provenanceRedacted, true);
			assert.equal(lockedSc.runs[0]?.agentId, '[redacted]');
			assert.deepEqual(lockedSc.provenance, []);
			assert.equal(lockedSc.reviews[0]?.anonymizationMap, null);

			// Operator HTTP/Web UI path (enforceBlindLock: false) retains full visibility
			const operatorInspect = singletonStore.inspectTask({
				taskId,
				includeRuns: true,
				includeProvenance: true,
				includeReviews: true,
				enforceBlindLock: false,
			});
			assert.equal(operatorInspect?.blindReviewActive, true);
			assert.equal(operatorInspect?.provenanceRedacted, false);
			assert.notEqual(operatorInspect?.runs?.[0]?.agentId, '[redacted]');
			assert.ok((operatorInspect?.provenance?.length ?? 0) >= 1);
			assert.deepEqual(operatorInspect?.reviews?.[0]?.anonymizationMap, {
				'Candidate-A': runsForTask[0]!.id,
			});

			// Once blind review completes, MCP unlocks provenance
			singletonStore.updateReviewRound(round.id, { status: 'completed' });
			const unlockedMcpInspect = await client.callTool({
				name: 'task_inspect',
				arguments: {
					task_id: taskId,
					include_provenance: true,
					include_reviews: true,
				},
			});
			const unlockedSc = unlockedMcpInspect.structuredContent as {
				blindReviewActive: boolean;
				provenanceRedacted: boolean;
				provenance: unknown[];
				reviews: Array<{ anonymizationMap: unknown }>;
			};
			assert.equal(unlockedSc.blindReviewActive, false);
			assert.equal(unlockedSc.provenanceRedacted, false);
			assert.ok(unlockedSc.provenance.length >= 1);
			assert.ok(unlockedSc.reviews[0]?.anonymizationMap !== null);
			// Verify review_patch returns structured JSON without inline GIT DIFF
			const patchTaskId = 'task-review-patch-mcp';
			const sampleDiff =
				'diff --git a/foo.ts b/foo.ts\n--- a/foo.ts\n+++ b/foo.ts\n@@ -1 +1 @@\n-old\n+new';
			singletonStore.saveTask({
				id: patchTaskId,
				contextId: String(sc.contextId),
				state: 'input-required',
				role: 'implementer',
				sourceHarness: 'mcp',
				handledBy: 'local-simulator',
				outputText: 'Ready for review',
				diffText: sampleDiff,
				statusText: 'Waiting for approval',
				pending: {
					workDir: join(dir, 'virtual-ws'),
					repoDir: dir,
					mode: 'virtual',
					isGit: false,
					diff: sampleDiff,
					changedFiles: ['foo.ts'],
					req: {
						taskId: patchTaskId,
						role: 'implementer',
						prompt: 'Patch foo',
						contextId: String(sc.contextId),
					},
				},
				history: [],
				updatedAt: new Date().toISOString(),
			});
			const reviewPatchRes = await client.callTool({
				name: 'review_patch',
				arguments: { task_id: patchTaskId, action: 'reject' },
			});
			const rpSc = reviewPatchRes.structuredContent as {
				ok: boolean;
				action: string;
				state: string;
				envelope?: { kind: string; changedFiles: string[] };
			};
			assert.equal(rpSc.ok, true);
			assert.equal(rpSc.action, 'reject');
			assert.equal(rpSc.state, 'canceled');
			assert.equal(rpSc.envelope?.kind, 'compact_result');
			assert.deepEqual(rpSc.envelope?.changedFiles, ['foo.ts']);
			const rpText =
				(reviewPatchRes.content as Array<{ type: string; text?: string }>)[0]?.text ?? '';
			assert.ok(!rpText.includes('--- GIT DIFF'));

			// Verify loadConfig works normally alongside singletonStore
			assert.ok(Object.keys(loadConfig().backends).length > 0);
		} finally {
			await client.close();
			await server.close();
			singletonStore.close();
			if (prevDbEnv === undefined) {
				delete process.env.AGENT_HUB_DB;
			} else {
				process.env.AGENT_HUB_DB = prevDbEnv;
			}
			if (prevCfgEnv === undefined) {
				delete process.env.AGENT_HUB_CONFIG;
			} else {
				process.env.AGENT_HUB_CONFIG = prevCfgEnv;
			}
		}
	});
});
