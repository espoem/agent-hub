import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import {
	COUNCIL_7_AGENTS,
	COUNCIL_7_GROUP_L_DECISIONS,
	COUNCIL_7_GROUP_L_STORIES,
} from './council5Data';
import { buildDefaultDagTemplate, executeDagPlan, validateAndPlanDag } from './dag';
import {
	assertSafeFederationUrl,
	dispatchToFederationPeer,
	FederationPeerInputSchema,
	probeFederationPeer,
} from './federation';
import { ROADMAP_IDEAS } from './roadmapData';
import { HubStore, loadConfig } from './store';
import { evaluateAgentTosGuard } from './tosCompliance';
import type { FederationPeerRecord } from './types';

describe('Hierarchical DAG Orchestrator', () => {
	it('computes topological parallel waves and rejects cycles and unknown dependencies', () => {
		const template = buildDefaultDagTemplate('Refactor sandbox');
		const plan = validateAndPlanDag(template);
		assert.deepEqual(plan.waves, [
			['plan'],
			['scout-audit', 'impl-worker'],
			['verify'],
			['integrator'],
		]);
		assert.equal(plan.integratorNodeId, 'integrator');

		// Cycle detection
		assert.throws(
			() =>
				validateAndPlanDag([
					{ id: 'a', title: 'A', role: 'scout', prompt: 'aaa', dependsOn: ['b'] },
					{ id: 'b', title: 'B', role: 'scout', prompt: 'bbb', dependsOn: ['a'] },
				]),
			/cycle/i,
		);

		// Missing dependency
		assert.throws(
			() =>
				validateAndPlanDag([
					{ id: 'a', title: 'A', role: 'scout', prompt: 'aaa', dependsOn: ['missing'] },
				]),
			/references unknown dependency/i,
		);
	});

	it('executes DAG waves in order, shares memory across waves, and persists run to SQLite', async () => {
		const store = new HubStore(':memory:');
		const cfg = loadConfig();
		const seenOrigins: string[] = [];
		try {
			const run = await executeDagPlan(
				store,
				cfg,
				{ objective: 'Verify end-to-end DAG integration' },
				async (req) => {
					seenOrigins.push(req.executionOrigin ?? 'interactive');
					return {
						ok: true,
						handledBy: 'local-simulator',
						handledHarness: 'hub-simulator',
						text: `Completed for role ${req.role}`,
						durationMs: 12,
					};
				},
			);
			assert.equal(run.status, 'completed');
			assert.equal(run.nodeResults.length, 5);
			assert.ok(
				seenOrigins.includes('dag-node'),
				'parallel wave nodes must tag executionOrigin=dag-node',
			);
			assert.ok(
				seenOrigins.includes('dag-integrator'),
				'integrator node must tag executionOrigin=dag-integrator',
			);
			assert.equal(store.listDagRuns(5).length, 1);
			assert.ok(store.queryMemories({ contextId: run.contextId, limit: 10 }).length >= 4);
		} finally {
			store.close();
		}
	});

	it('aborts remaining waves and marks run rolled-back when abortOnFailure is true', async () => {
		const store = new HubStore(':memory:');
		const cfg = loadConfig();
		try {
			let calls = 0;
			const run = await executeDagPlan(
				store,
				cfg,
				{ objective: 'Test rollback on wave failure', abortOnFailure: true },
				async (req) => {
					calls += 1;
					if (req.role === 'implementer') {
						return { ok: false, text: 'Synthetic implementation failure', durationMs: 8 };
					}
					return {
						ok: true,
						handledBy: 'local-simulator',
						handledHarness: 'hub-simulator',
						text: 'OK',
						durationMs: 5,
					};
				},
			);
			assert.equal(run.status, 'rolled-back');
			assert.equal(calls, 3, 'integrator wave should not execute after wave 2 failure');
			const integratorRes = run.nodeResults.find((n) => n.nodeId === 'integrator');
			assert.equal(integratorRes?.status, 'skipped');
		} finally {
			store.close();
		}
	});

	it('enforces ToS guard modes on dag-node waves (blocks in strict-api-only, allows 1/vendor in cross-harness-official-cli)', () => {
		const cfg = loadConfig();
		const claudeCfg = cfg.backends['claude-sub'];
		const strictGuard = evaluateAgentTosGuard('claude-sub', claudeCfg, {
			origin: 'dag-node',
			mode: 'strict-api-only',
			env: {},
		});
		assert.equal(strictGuard.allowed, false);
		assert.equal(strictGuard.code, 'dag_fanout_prohibited');

		const crossHarnessGuard = evaluateAgentTosGuard('claude-sub', claudeCfg, {
			origin: 'dag-node',
			mode: 'cross-harness-official-cli',
			managedByHarnessQueue: true,
			env: {},
		});
		assert.equal(crossHarnessGuard.allowed, true);
	});
});

describe('A2A Multi-Hub Federation', () => {
	it('enforces SSRF and transport security rules on peer URLs and env-var-only Bearer auth', () => {
		assert.doesNotThrow(() => assertSafeFederationUrl('https://hub.example.internal'));
		assert.doesNotThrow(() => assertSafeFederationUrl('http://127.0.0.1:3001'));
		assert.throws(() => assertSafeFederationUrl('http://hub.example.com'));
		assert.throws(() => assertSafeFederationUrl('http://169.254.169.254/latest/meta-data'));
		assert.throws(() => assertSafeFederationUrl('https://user:pass@hub.example.com'));

		const badBearer = FederationPeerInputSchema.safeParse({
			name: 'Team Hub',
			url: 'https://hub.example.com',
			roles: ['implementer'],
			authMode: 'bearer',
			authEnvVar: 'sk-raw-secret-not-allowed',
		});
		assert.equal(badBearer.success, false);

		const goodBearer = FederationPeerInputSchema.safeParse({
			name: 'Team Hub',
			url: 'https://hub.example.com',
			roles: ['implementer'],
			authMode: 'bearer',
			authEnvVar: 'TEAM_HUB_TOKEN',
		});
		assert.equal(goodBearer.success, true);
	});

	it('probes Agent Card and delegates A2A tasks/send against a loopback peer, with local fallback on failure', async () => {
		const server = createServer((req, res) => {
			if (req.url === '/.well-known/agent-card.json') {
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(
					JSON.stringify({
						name: 'Remote Loopback Hub',
						skills: [{ id: 'scout' }, { id: 'implementer' }],
					}),
				);
				return;
			}
			if (req.url === '/a2a' && req.method === 'POST') {
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(
					JSON.stringify({
						jsonrpc: '2.0',
						id: '1',
						result: {
							id: 'remote-task-42',
							artifacts: [{ parts: [{ type: 'text', text: 'Response from remote A2A hub' }] }],
						},
					}),
				);
				return;
			}
			res.writeHead(404);
			res.end();
		});

		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
		const { port } = server.address() as AddressInfo;

		const peer: FederationPeerRecord = {
			id: 'peer-loopback',
			name: 'Loopback Peer',
			url: `http://127.0.0.1:${port}`,
			roles: ['scout'],
			authMode: 'none',
			authEnvVar: null,
			enabled: true,
			timeoutMs: 4000,
			lastHealthStatus: 'unknown',
			lastLatencyMs: null,
			lastAgentCardName: null,
			lastCheckedAt: null,
			lastError: null,
			updatedAt: new Date().toISOString(),
		};

		try {
			const health = await probeFederationPeer(peer);
			assert.equal(health.status, 'healthy');
			assert.equal(health.agentCardName, 'Remote Loopback Hub');
			assert.equal(health.skillsCount, 2);

			const delegated = await dispatchToFederationPeer(peer, {
				role: 'scout',
				prompt: 'Check remote peer',
				contextId: 'ctx-fed-1',
			});
			assert.equal(delegated.ok, true);
			assert.equal(delegated.delegatedTo, 'remote-peer');
			assert.equal(delegated.remoteTaskId, 'remote-task-42');
			assert.match(delegated.outputText, /remote A2A hub/);
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}

		// Now server is closed -> verify clean local fallback
		const fallbackRes = await dispatchToFederationPeer(
			peer,
			{ role: 'scout', prompt: 'Fallback check', contextId: 'ctx-fed-2' },
			{
				localFallback: async () => ({ ok: true, text: 'Resolved locally via fallback' }),
			},
		);
		assert.equal(fallbackRes.ok, true);
		assert.equal(fallbackRes.delegatedTo, 'local-fallback');
		assert.match(fallbackRes.outputText, /locally/);
	});
});

describe('7-Agent Architecture Review & Complete 30/30 Roadmap', () => {
	it('marks all 30 roadmap ideas (S + M + L) as implemented and defines all 7 review panel members', () => {
		assert.equal(ROADMAP_IDEAS.length, 30);
		assert.equal(ROADMAP_IDEAS.filter((i) => i.implemented).length, 30);
		assert.equal(COUNCIL_7_AGENTS.length, 7);
		assert.equal(COUNCIL_7_GROUP_L_DECISIONS.length, 3);
		assert.equal(COUNCIL_7_GROUP_L_STORIES.length, 3);
	});
});
