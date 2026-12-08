import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { BundleValidationError, HttpError, toErrorMessage } from './errors';
import { runRole } from './runner';
import { decryptMemoryBundle, encryptMemoryBundle, redactSecrets } from './security';
import { getDefaultDbPath, HubStore } from './store';
import { dispatchAndPersistTask, reviewPendingTaskPatch } from './taskService';
import type { HubConfig, TaskRecord, UnifiedEvent } from './types';

function makeTempStore(): { store: HubStore; dir: string } {
	const dir = mkdtempSync(join(tmpdir(), 'hub-review-fixes-'));
	return { store: new HubStore(join(dir, 'test.sqlite')), dir };
}

const TEST_CFG: HubConfig = {
	defaults: {
		defaultRole: 'implementer',
		timeoutMs: 10_000,
		failureThreshold: 2,
		baseCooldownMs: 30_000,
		maxCooldownMs: 120_000,
		maxDepth: 2,
		maxHistoryMessages: 20,
		sandbox: 'none',
		preHandoffThreshold: 0.85,
		autoHandoffOnFallback: true,
		dlpEnabled: true,
		scoutCacheTtlSec: 300,
	},
	backends: {
		'local-simulator': {
			type: 'simulator',
			harness: 'hub-simulator',
			layer: 'simulator',
			description: 'Test simulator',
		},
	},
	roleProfiles: {
		implementer: {
			strategy: 'fallback',
			description: 'Test implementer',
			isolate: true,
			isolationMode: 'worktree',
			requireApproval: true,
			backends: ['local-simulator'],
		},
	},
};

describe('Code review hardening invariants', () => {
	it('rolls back SQLite writes and suppresses buffered SSE/MCP events when a transaction throws', () => {
		const { store, dir } = makeTempStore();
		try {
			const emitted: UnifiedEvent[] = [];
			const unsub = store.onEvent((ev) => emitted.push(ev));

			assert.throws(() => {
				store.runInTransaction(() => {
					store.addMemory({
						title: 'Should roll back',
						content: 'Transactional rollback verification content',
						scope: 'project',
						kind: 'fact',
						sourceHarness: 'ui',
					});
					throw new Error('simulated failure mid-transaction');
				});
			}, /simulated failure mid-transaction/);

			unsub();

			assert.equal(store.queryMemories({ search: 'Should roll back' }).length, 0);
			assert.equal(store.queryEvents({ limit: 20 }).length, 0);
			assert.equal(emitted.length, 0, 'rolled-back events must never be emitted to subscribers');

			// Subsequent committed transaction emits events and maintains SHA-256 hash chain
			const emittedAfter: UnifiedEvent[] = [];
			const unsub2 = store.onEvent((ev) => emittedAfter.push(ev));
			store.addMemory({
				title: 'Committed fact',
				content: 'Persisted after rollback recovery',
				scope: 'project',
				kind: 'decision',
				sourceHarness: 'mcp',
			});
			unsub2();

			assert.equal(store.queryMemories({ limit: 10 }).length, 1);
			assert.equal(emittedAfter.length, 1);
			assert.equal(store.verifyEventChain().valid, true);
		} finally {
			store.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('resolves default DB path dynamically from AGENT_HUB_DB instead of freezing at import time', () => {
		const prev = process.env.AGENT_HUB_DB;
		try {
			process.env.AGENT_HUB_DB = '/tmp/dynamic-hub-path.sqlite';
			assert.equal(getDefaultDbPath(), '/tmp/dynamic-hub-path.sqlite');
			delete process.env.AGENT_HUB_DB;
			assert.ok(getDefaultDbPath().endsWith(join('data', 'agent-hub.sqlite')));
		} finally {
			if (prev === undefined) delete process.env.AGENT_HUB_DB;
			else process.env.AGENT_HUB_DB = prev;
		}
	});

	it('enforces typed HttpError codes and atomic audit trail in taskService', async () => {
		const { store, dir } = makeTempStore();
		try {
			await assert.rejects(
				() =>
					reviewPendingTaskPatch(store, TEST_CFG, 'nonexistent-task', {
						action: 'approve',
						actorHarness: 'ui',
					}),
				(err: unknown) => err instanceof HttpError && err.statusCode === 404,
			);

			const sampleDiff = [
				'--- a/src/sample.ts',
				'+++ b/src/sample.ts',
				'@@ -1,2 +1,3 @@',
				' export const a = 1;',
				'+export const b = 2;',
			].join('\n');

			const pendingTask: TaskRecord = {
				id: 'task-review-1',
				contextId: 'ctx-review',
				state: 'input-required',
				role: 'implementer',
				sourceHarness: 'mcp',
				handledBy: 'local-simulator',
				outputText: 'Generated sample diff',
				diffText: sampleDiff,
				statusText: 'Waiting for approval',
				pending: {
					mode: 'virtual',
					isGit: false,
					repoDir: dir,
					workDir: dir,
					diff: sampleDiff,
					changedFiles: ['src/sample.ts'],
					req: {
						prompt: 'Add constant b',
						role: 'implementer',
						contextId: 'ctx-review',
						sourceHarness: 'mcp',
					},
				},
				history: [],
				updatedAt: new Date().toISOString(),
			};
			store.saveTask(pendingTask);

			// Invalid hunk ID -> HttpError 400 and task remains pending
			await assert.rejects(
				() =>
					reviewPendingTaskPatch(store, TEST_CFG, pendingTask.id, {
						action: 'approve',
						actorHarness: 'mcp',
						selectedHunks: ['nonexistent-hunk-id'],
					}),
				(err: unknown) => err instanceof HttpError && err.statusCode === 400,
			);
			assert.equal(store.getTask(pendingTask.id)?.state, 'input-required');

			// Reject cancels task and records patch.rejected event
			const rejected = await reviewPendingTaskPatch(store, TEST_CFG, pendingTask.id, {
				action: 'reject',
				actorHarness: 'a2a',
			});
			assert.equal(rejected.ok, true);
			assert.equal(rejected.task.state, 'canceled');
			assert.equal(rejected.task.pending, null);
			const events = store.queryEvents({ limit: 10 });
			assert.ok(events.some((ev) => ev.eventType === 'patch.rejected' && ev.harness === 'a2a'));

			// Dispatch via taskService persists completed/pending task cleanly
			const dispatched = await dispatchAndPersistTask(store, TEST_CFG, {
				role: 'implementer',
				prompt: 'Implement guard check',
				sourceHarness: 'ui',
				isolate: true,
				requireApproval: true,
			});
			assert.equal(dispatched.ok, true);
			assert.equal(dispatched.task.state, 'input-required');
			assert.ok(store.getTask(dispatched.task.id));
		} finally {
			store.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('throws typed BundleValidationError on invalid or tampered .ahub bundles', () => {
		assert.throws(
			() => encryptMemoryBundle([], '123'),
			(err: unknown) => err instanceof BundleValidationError,
		);

		const bundle = encryptMemoryBundle([], 'strong-passphrase-2026');
		const tampered = { ...bundle, plaintextSha256: '0'.repeat(64) };
		assert.throws(
			() => decryptMemoryBundle(tampered, 'strong-passphrase-2026'),
			(err: unknown) => err instanceof BundleValidationError,
		);

		assert.throws(
			() => decryptMemoryBundle({ format: 'wrong' } as never, 'strong-passphrase-2026'),
			(err: unknown) => err instanceof BundleValidationError,
		);
	});

	it('redacts secrets without corrupting regex replacement special tokens like $& or $1', () => {
		const input =
			'key=sk-live12345678901234567890 Authorization: Bearer abcdefghijklmnopqrstuvwx MY_API_KEY="val$&secret999"';
		const res = redactSecrets(input);
		assert.equal(res.totalRedacted, 3);
		assert.ok(!res.redacted.includes('sk-live'));
		assert.ok(!res.redacted.includes('abcdefghijklmnopqrstuvwx'));
		assert.ok(!res.redacted.includes('val$&secret999'));
		assert.ok(res.redacted.includes('[REDACTED:API_KEY]'));
		assert.ok(res.redacted.includes('Authorization: Bearer [REDACTED:BEARER]'));
		assert.ok(res.redacted.includes('MY_API_KEY="[REDACTED:ENV_SECRET]"'));
	});

	it('extracts safe messages via toErrorMessage for all thrown value types', () => {
		assert.equal(toErrorMessage(new Error('boom')), 'boom');
		assert.equal(toErrorMessage('plain text'), 'plain text');
		assert.equal(toErrorMessage({ code: 42 }), '{"code":42}');
		const circular: Record<string, unknown> = {};
		circular.self = circular;
		assert.equal(typeof toErrorMessage(circular), 'string');
	});

	it('falls back in race strategy when first-token winner prints stdout then exits non-zero', async () => {
		const { store, dir } = makeTempStore();
		try {
			const raceCfg: HubConfig = {
				...TEST_CFG,
				backends: {
					...TEST_CFG.backends,
					'failing-cli': {
						type: 'cli',
						harness: 'opencode',
						layer: 'execution-fast',
						description: 'Emits stdout chunk then exits 1',
						cmd: process.execPath,
						args: ['-e', "process.stdout.write('simulated limit error'); process.exit(1);"],
						timeoutMs: 5_000,
					},
				},
				roleProfiles: {
					scout: {
						strategy: 'race',
						hedgeDelayMs: 5_000,
						description: 'Test race fallback',
						readOnly: true,
						backends: ['failing-cli', 'local-simulator'],
					},
				},
			};

			const result = await runRole(
				raceCfg,
				{
					role: 'scout',
					prompt: 'Check fallback after stdout error chunk',
					cwd: dir,
					contextId: 'ctx-race-fallback',
					traceId: 'trace-race-fallback',
					sourceHarness: 'antigravity',
				},
				{},
				store,
			);

			assert.equal(result.ok, true);
			assert.equal(result.handledBy, 'local-simulator');
			assert.ok(
				(result.fallbackTrace ?? []).some((e) => e.includes('failing-cli')),
				'fallbackTrace should record the failing first-token candidate',
			);
		} finally {
			store.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('uses --server rather than removed --attach for opencode warm daemon attachArgs', () => {
		const agentsCfg = JSON.parse(readFileSync(join(process.cwd(), 'config/agents.json'), 'utf8'));
		const attachArgs: string[] = agentsCfg.backends?.['opencode-go']?.warm?.attachArgs ?? [];
		assert.ok(attachArgs.includes('--server'), 'expected --server in opencode-go warm.attachArgs');
		assert.ok(!attachArgs.includes('--attach'), 'removed --attach flag must not be present');
	});
});
