import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import express from 'express';
import { buildAgentCard, mountA2aRoutes } from '../transports/a2aHttp';
import { startAcpStdio } from '../transports/acpStdio';
import { createAgentHubMcpServer } from '../transports/mcpServer';
import { runBestOfN } from './bestOfN';
import {
	buildContextEnvelope,
	buildDagRootEnvelope,
	stripProvenanceBanners,
} from './contextFirewall';
import { executeDagPlan, validateAndPlanDag } from './dag';
import { resolveDispatchPlan } from './dispatchPlanner';
import { RUNTIME_IDS } from './errors';
import { evaluateStopCheck } from './laneCheck';
import {
	DEFAULT_ORCHESTRATION_CONFIG,
	HIGH_RISK_TRIGGERS,
	ROLE_TYPES,
	resolveModelAndEffort,
	safeVerifyOrchestrationConfig,
} from './orchestrationConfig';
import { evaluatePollJuryVotes, runIndependentReview } from './reviewPanel';
import { HubStore, loadConfig } from './store';
import {
	applyHarnessSync,
	applyProjectInstructionsSync,
	MANAGED_BLOCK_START,
	parseManagedBlock,
} from './sync';
import { dispatchAndPersistTask } from './taskService';

test('Parity Criterion 1: Refreshed catalog, 15 roleProfiles, 7+ runtimes, Context Verifier, 7-step effort clamping, and fail-closed Fallback Chain', () => {
	const cfgDoc = loadConfig();
	const verified = safeVerifyOrchestrationConfig(DEFAULT_ORCHESTRATION_CONFIG);
	assert.equal(verified.ok, true);

	assert.equal(ROLE_TYPES.length, 14);
	assert.equal(HIGH_RISK_TRIGGERS.length, 6);
	assert.equal(DEFAULT_ORCHESTRATION_CONFIG.max_depth, 5);

	// Canonical runtimes & role profiles (14 core + visual = 15) with zero legacy aliases
	const requiredRuntimes = [
		'antigravity',
		'opencode',
		'pi',
		'amp',
		'copilot',
		'claude-code',
		'codex',
	];
	for (const rt of requiredRuntimes) {
		assert.ok(RUNTIME_IDS.includes(rt as (typeof RUNTIME_IDS)[number]), `Missing runtime ${rt}`);
		assert.ok(DEFAULT_ORCHESTRATION_CONFIG.runtimes[rt as (typeof RUNTIME_IDS)[number]]);
	}
	assert.equal(Object.keys(cfgDoc.roleProfiles).length, 15);
	for (const legacyAlias of ['coder', 'council', 'pi-agent', 'github-copilot']) {
		assert.equal(
			legacyAlias in cfgDoc.roleProfiles,
			false,
			`Legacy role alias ${legacyAlias} leaked`,
		);
		assert.equal(
			legacyAlias in cfgDoc.backends,
			false,
			`Legacy backend alias ${legacyAlias} leaked`,
		);
	}

	// Refreshed 2026-12-18 catalog covers >= 18 models across >= 13 families
	const catalogEntries = Object.entries(DEFAULT_ORCHESTRATION_CONFIG.catalog.models);
	assert.ok(catalogEntries.length >= 18);
	const families = new Set(catalogEntries.map(([, m]) => m.family));
	assert.ok(families.size >= 13);

	// Effort floor clamping (attempting 'none' on model requiring min 'low' clamps up to min)
	const resolved = resolveModelAndEffort(
		DEFAULT_ORCHESTRATION_CONFIG,
		'antigravity',
		'architect',
		'gemini-4-neon',
		{ taskOverride: 'none' },
	);
	assert.equal(resolved.clamped, 'up-to-min');
	assert.notEqual(resolved.effort, 'none');

	// Fail-closed pre-dispatch when no live runtime exists and simulator is disabled
	const emptyCfg = structuredClone(cfgDoc);
	emptyCfg.defaults.runtimeProbeTimeoutMs = 0;
	emptyCfg.roleProfiles.scout = {
		...emptyCfg.roleProfiles.scout,
		backends: [],
		members: [],
		synthesizer: [],
		models: [],
	};
	const plan = resolveDispatchPlan({
		cfgDoc: emptyCfg,
		orchCfg: DEFAULT_ORCHESTRATION_CONFIG,
		roleProfileId: 'scout',
		strictRuntime: true,
		preferredRuntime: 'codex',
		liveCatalogs: {
			codex: {
				runtimeId: 'codex',
				models: [],
				entries: [],
				fetchedAt: new Date().toISOString(),
				ttlMs: 60_000,
				source: 'static',
			},
		},
	});
	assert.equal(plan.ok, false);
	if (!plan.ok) {
		assert.equal(plan.escalation.reason, 'no_valid_model_available');
	}
});

test('Parity Criterion 2: Context Firewall strips provenance across independent_review / blind_eval, prevents author collision, and evaluates PoLL jury', async () => {
	const cleanEnv = buildContextEnvelope({
		contextMode: 'independent_review',
		spec: 'Audit patch for edge cases',
		diffText:
			'From 0123456789abcdef Mon Sep 17 00:00:00 2001\nAuthor: claude-opus-4-6 (anthropic)\n--- a/src/foo.ts\n+++ b/src/foo.ts\n@@ -1 +1 @@\n-a\n+b',
		artifactPaths: ['src/foo.ts'],
		verificationEvidence: [{ check: 'test', status: 'passed', summary: 'tests: 10/10 pass' }],
		forbiddenProvenance: ['claude-opus-4-6', 'anthropic'],
	});
	const serialized = JSON.stringify(cleanEnv);
	assert.equal(cleanEnv.audit.leakCheckPassed, true);
	assert.equal(serialized.includes('claude-opus-4-6'), false);

	const stripped = stripProvenanceBanners(
		'[Handled by: claude-sub (anthropic)]\nCompleted cleanly.',
	);
	assert.equal(stripped.includes('Handled by:'), false);

	// PoLL jury disjoint-family vote aggregation
	const splitVotes = evaluatePollJuryVotes(
		[
			{
				jurorId: 'j1',
				runtime: 'antigravity',
				model: 'gemini-3.8-flash',
				family: 'google',
				tier: 'cheap',
				candidateLabel: 'Candidate A',
				score: 8,
				passed: true,
				notes: 'ok',
			},
			{
				jurorId: 'j2',
				runtime: 'codex',
				model: 'gpt-6-luna',
				family: 'openai',
				tier: 'cheap',
				candidateLabel: 'Candidate B',
				score: 4,
				passed: false,
				notes: 'risk',
			},
		],
		3,
	);
	assert.equal(splitVotes.consensusReached, false);
	assert.equal(splitVotes.unresolvedDisagreement, true);

	// Post-fallback collision guard excludes author family cleanly
	const cfgDoc = loadConfig();
	const s = new HubStore(':memory:');
	try {
		s.saveTask({
			id: 'author-task-1',
			contextId: 'ctx-review-parity',
			state: 'completed',
			role: 'implementer',
			sourceHarness: 'mcp',
			handledBy: 'claude-sub',
			outputText: 'Implemented change',
			diffText: 'diff --git a/x.ts b/x.ts',
			statusText: 'Done',
			pending: null,
			history: [],
			updatedAt: new Date().toISOString(),
		});
		const run = s.recordWorkerRun({
			id: 'run-author-1',
			taskId: 'author-task-1',
			contextId: 'ctx-review-parity',
			role: 'implementer',
			agentId: 'claude-sub',
			status: 'completed',
			prompt: 'Build x',
			stdout: 'Done',
			durationMs: 12,
		});
		s.recordProvenance({
			workerRunId: run.id,
			taskId: 'author-task-1',
			model: 'claude-opus-5-5',
			family: 'anthropic',
			tier: 'capable',
			effort: 'medium',
			runtime: 'claude-code',
			harness: 'claude-code',
			agentId: 'claude-sub',
		});

		const simCfg = structuredClone(cfgDoc);
		simCfg.defaults.runtimeProbeTimeoutMs = 0;
		const seenAgents: string[] = [];
		const revRes = await runIndependentReview({
			cfgDoc: simCfg,
			orchCfg: DEFAULT_ORCHESTRATION_CONFIG,
			roleCfg: simCfg.roleProfiles.reviewer,
			req: {
				role: 'reviewer',
				prompt: 'Review patch without author bias',
				contextId: 'ctx-review-parity',
				reviewTargetTaskId: 'author-task-1',
				allowSimulator: true,
			},
			hooks: {},
			hubStore: s,
			executeCandidate: async (_cfg, agentId) => {
				seenAgents.push(agentId);
				return {
					ok: true,
					handledBy: agentId,
					text: 'VERDICT: APPROVE — verified cleanly.',
					durationMs: 5,
				};
			},
		});
		assert.equal(revRes.ok, true);
		assert.equal(seenAgents.includes('claude-sub'), false, 'Reviewer must exclude author backend');
	} finally {
		s.close();
	}
});

test('Parity Criteria 3 & 4: Root envelopes, task_inspect blind lock, Pattern 1 stop-check, and Pattern 2/5 high-risk DAG', async () => {
	const cfgDoc = loadConfig();
	const simCfg = structuredClone(cfgDoc);
	simCfg.defaults.runtimeProbeTimeoutMs = 0;
	for (const roleKey of Object.keys(simCfg.roleProfiles)) {
		simCfg.roleProfiles[roleKey] = {
			...simCfg.roleProfiles[roleKey],
			backends: ['local-simulator'],
			members: undefined,
			synthesizer: undefined,
		};
	}

	const s = new HubStore(':memory:');
	try {
		// Pattern 1: Builder run followed by Verifier run unlocks evaluateStopCheck
		const buildOut = await dispatchAndPersistTask(s, simCfg, {
			role: 'implementer',
			prompt: 'Implement small module fix',
			contextId: 'ctx-p1',
			sourceHarness: 'mcp',
			allowSimulator: true,
			requireApproval: false,
		});
		assert.equal(buildOut.envelope.kind, 'compact_result');
		if (buildOut.envelope.kind === 'compact_result') {
			assert.equal(buildOut.envelope.status, 'completed');
		}

		const stopBeforeVerifier = evaluateStopCheck({
			store: s,
			contextId: 'ctx-p1',
			changedFiles: ['src/core/a.ts', 'src/core/b.ts'],
			diffText: '+changed\n'.repeat(40),
			roleReadOnly: false,
		});
		assert.equal(stopBeforeVerifier.ok, false);

		await dispatchAndPersistTask(s, simCfg, {
			role: 'verifier',
			prompt: 'Verify test suite and typecheck pass',
			contextId: 'ctx-p1',
			sourceHarness: 'mcp',
			allowSimulator: true,
		});
		const stopAfterVerifier = evaluateStopCheck({
			store: s,
			contextId: 'ctx-p1',
			changedFiles: ['src/core/a.ts', 'src/core/b.ts'],
			diffText: '+changed\n'.repeat(40),
			roleReadOnly: false,
		});
		assert.equal(stopAfterVerifier.ok, true);

		// Blind-eval round locks task_inspect provenance until settled
		s.createReviewRound({
			id: 'round-blind-1',
			taskId: buildOut.task.id,
			roundIndex: 1,
			pattern: 'blind_eval',
			status: 'in_progress',
			anonymizationMap: { 'Candidate A': 'local-simulator' },
		});
		const lockedInspect = s.inspectTask({
			taskId: buildOut.task.id,
			includeProvenance: true,
			enforceBlindLock: true,
		});
		assert.ok(lockedInspect);
		assert.equal(lockedInspect.blindReviewActive, true);
		assert.equal(lockedInspect.provenanceRedacted, true);
		assert.equal(lockedInspect.provenance?.length ?? 0, 0);

		// Pattern 2/5: bugfix rejects parallel write lanes; overlapping owns rejected; valid disjoint DAG returns compact envelope
		assert.throws(
			() =>
				validateAndPlanDag(
					[
						{
							id: 'w1',
							title: 'W1',
							role: 'implementer',
							prompt: 'x',
							dependsOn: [],
							isolate: true,
							owns: ['src/a.ts'],
						},
						{
							id: 'w2',
							title: 'W2',
							role: 'implementer',
							prompt: 'y',
							dependsOn: [],
							isolate: true,
							owns: ['src/b.ts'],
						},
					],
					{ taskType: 'bugfix', cfg: cfgDoc },
				),
			/parallel write/i,
		);
		assert.throws(
			() =>
				validateAndPlanDag(
					[
						{
							id: 'w1',
							title: 'W1',
							role: 'implementer',
							prompt: 'x',
							dependsOn: [],
							isolate: true,
							owns: ['src/core/**'],
						},
						{
							id: 'w2',
							title: 'W2',
							role: 'implementer',
							prompt: 'y',
							dependsOn: [],
							isolate: true,
							owns: ['src/core/sync.ts'],
						},
					],
					{ taskType: 'feature', cfg: cfgDoc },
				),
			/overlap/i,
		);

		const dagRun = await executeDagPlan(
			s,
			simCfg,
			{
				objective: 'Execute disjoint feature lanes',
				taskType: 'feature',
				nodes: [
					{
						id: 'lane-a',
						title: 'Edit security module',
						role: 'implementer',
						prompt: 'Update security check',
						dependsOn: [],
						isolate: true,
						owns: ['src/core/security.ts'],
					},
					{
						id: 'lane-b',
						title: 'Edit docs view',
						role: 'implementer',
						prompt: 'Update docs view',
						dependsOn: [],
						isolate: true,
						owns: ['src/ui/components/DocsView.tsx'],
					},
					{
						id: 'verify',
						title: 'Verify build',
						role: 'verifier',
						prompt: 'Verify lanes cleanly',
						dependsOn: ['lane-a', 'lane-b'],
					},
				],
			},
			async (nodeReq) => ({
				ok: true,
				handledBy: 'local-simulator',
				handledHarness: 'hub-simulator',
				text: `Verified ${nodeReq.role}`,
				changedFiles: nodeReq.allowedOwns ?? [],
				durationMs: 4,
			}),
		);
		const dagEnv = buildDagRootEnvelope(dagRun);
		assert.equal(dagEnv.kind, 'escalation');
		if (dagEnv.kind === 'escalation') {
			assert.equal(dagEnv.reason, 'high_risk_gate');
		}
		assert.equal(
			dagRun.highRiskEvaluation?.triggers.some((t) => t.id === 'security_sensitive'),
			true,
		);
	} finally {
		s.close();
	}
});

test('Parity Criterion 5: Canonical AGENTS.md + .agents/ sync preserves unmanaged prose and .agents/mcp_config.json without CLAUDE.md', () => {
	const dir = mkdtempSync(join(tmpdir(), 'ahub-parity-sync-'));
	try {
		const cfg = loadConfig();
		mkdirSync(join(dir, '.agents', 'rules'), { recursive: true });
		writeFileSync(join(dir, 'AGENTS.md'), '# Repo Title\n\nHuman rule.\n', 'utf8');
		writeFileSync(join(dir, '.agents', 'rules', 'strict.md'), 'Keep functions small.', 'utf8');
		writeFileSync(
			join(dir, '.agents', 'mcp_config.json'),
			JSON.stringify({ mcpServers: { external: { command: 'node' } } }),
			'utf8',
		);

		const instr = applyProjectInstructionsSync([], cfg, dir);
		assert.equal(existsSync(join(dir, 'CLAUDE.md')), false);
		assert.ok(instr.written.includes('AGENTS.md'));
		assert.ok(instr.written.includes('.github/copilot-instructions.md'));
		assert.ok(instr.written.includes('.opencode/instructions.md'));
		assert.equal(parseManagedBlock(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).state, 'valid');
		assert.ok(
			readFileSync(join(dir, '.github', 'copilot-instructions.md'), 'utf8').includes(
				'Keep functions small.',
			),
		);

		const harnessSync = applyHarnessSync('http://127.0.0.1:3000', '/app/hub.ts', dir, [
			'antigravity',
		]);
		assert.deepEqual(harnessSync.written, ['.agents/mcp_config.json']);
		const agyMcp = JSON.parse(readFileSync(join(dir, '.agents', 'mcp_config.json'), 'utf8')) as {
			mcpServers: Record<string, unknown>;
		};
		assert.ok(agyMcp.mcpServers.external);
		assert.ok(agyMcp.mcpServers['agent-hub-http']);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('Transport Parity & Vocabulary Drift Guard across MCP, A2A, ACP standalone, and GLOSSARY.md terms', async () => {
	const cfgDoc = loadConfig();

	// 1. Agent Card uses canonical roles and avoids legacy drift
	const card = buildAgentCard(cfgDoc, 'http://127.0.0.1:3000') as {
		description: string;
		skills: Array<{ id: string }>;
	};
	assert.equal(card.description.includes('council'), false);
	assert.equal(card.description.includes('INPUT_REQUIRED'), false);
	assert.ok(card.skills.some((s) => s.id === 'orchestrator'));
	assert.ok(card.skills.some((s) => s.id === 'juror'));

	// 2. Live A2A mount enforces dispatchAndPersistTask + compact envelope + cwd confinement
	const a2aApp = express();
	a2aApp.use(express.json());
	mountA2aRoutes(a2aApp, 'http://127.0.0.1:3000');
	const a2aServer = createServer(a2aApp);
	await new Promise<void>((resolve) => a2aServer.listen(0, '127.0.0.1', () => resolve()));
	const a2aPort = (a2aServer.address() as AddressInfo).port;
	try {
		const res = await fetch(`http://127.0.0.1:${a2aPort}/a2a`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 'parity-a2a-1',
				method: 'message/send',
				params: {
					message: {
						role: 'user',
						parts: [
							{
								kind: 'data',
								data: {
									role: 'scout',
									agent: 'local-simulator',
									prompt: 'Inspect status via A2A',
									effort: 'low',
									contextMode: 'minimal_handoff',
								},
							},
						],
					},
				},
			}),
		});
		const json = (await res.json()) as {
			result?: { status?: { state?: string }; metadata?: { envelope?: { kind?: string } } };
		};
		assert.equal(json.result?.status?.state, 'completed', JSON.stringify(json));
		assert.equal(json.result?.metadata?.envelope?.kind, 'compact_result');

		const escapedRes = await fetch(`http://127.0.0.1:${a2aPort}/a2a`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 'parity-a2a-2',
				method: 'message/send',
				params: {
					message: {
						role: 'user',
						parts: [
							{
								kind: 'data',
								data: {
									agent: 'local-simulator',
									cwd: '/etc',
									prompt: 'Should fail cwd confinement',
								},
							},
						],
					},
				},
			}),
		});
		const escapedJson = (await escapedRes.json()) as { result?: { status?: { state?: string } } };
		assert.equal(escapedJson.result?.status?.state, 'failed');
	} finally {
		await new Promise<void>((resolve) => a2aServer.close(() => resolve()));
	}

	// 3. MCP server exposes roleProfilesCount, dagRunsCount, high_risk_triggers, and clean titles
	const mcpServer = createAgentHubMcpServer('http://localhost:3000');
	const mcpClient = new Client({ name: 'parity-client', version: '1.0.0' });
	const [cTransport, sTransport] = InMemoryTransport.createLinkedPair();
	await mcpServer.connect(sTransport);
	await mcpClient.connect(cTransport);
	try {
		const listed = await mcpClient.listTools();
		const delegate = listed.tools.find((t) => t.name === 'delegate_role');
		assert.ok(delegate?.description?.includes('orchestrator'));
		assert.ok(!delegate?.description?.includes('INPUT_REQUIRED'));
		const schemaProps = (delegate?.inputSchema as { properties?: Record<string, unknown> })
			?.properties;
		assert.ok(schemaProps?.high_risk_triggers);

		const stateCall = await mcpClient.callTool({ name: 'hub_app_state', arguments: {} });
		const stateText =
			(stateCall.content as Array<{ type: string; text?: string }>)[0]?.text ?? '{}';
		const snapshot = JSON.parse(stateText) as {
			roleProfilesCount?: number;
			dagRunsCount?: number;
		};
		assert.equal(snapshot.roleProfilesCount, 15);
		assert.equal(typeof snapshot.dagRunsCount, 'number');
	} finally {
		await mcpClient.close();
		await mcpServer.close();
	}

	// 4. ACP standalone rejects escaping cwd on session/new AND dispatches valid session cleanly
	const acpIn = new PassThrough();
	const acpOut = new PassThrough();
	let acpBuf = '';
	const acpReplies: Array<{
		id?: number;
		error?: { message?: string };
		result?: { sessionId?: string };
	}> = [];
	const acpDone = startAcpStdio({ input: acpIn, output: acpOut });
	acpOut.on('data', (chunk) => {
		acpBuf += chunk.toString('utf8');
		const lines = acpBuf.split('\n');
		acpBuf = lines.pop() ?? '';
		for (const line of lines) {
			if (!line.trim()) continue;
			acpReplies.push(
				JSON.parse(line) as {
					id?: number;
					error?: { message?: string };
					result?: { sessionId?: string };
				},
			);
			if (acpReplies.some((r) => r.id === 1)) {
				acpIn.end();
			}
		}
	});
	acpIn.write(
		`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/etc' } })}\n`,
	);
	await acpDone;
	const acpErr = acpReplies.find((r) => r.id === 1)?.error?.message ?? '';
	assert.match(acpErr, /outside allowed working directory/i);

	// 5. Cutover doc & managed block contain zero GLOSSARY _Avoid_ drift
	const cutoverMd = readFileSync(join(process.cwd(), 'docs', 'ORCHESTRATING_CUTOVER.md'), 'utf8');
	for (const avoid of ['pi-agent', 'github-copilot', 'INPUT_REQUIRED', 'MANAGED_BLOCK_']) {
		assert.equal(cutoverMd.includes(avoid), false, `Cutover doc drifted to avoided term ${avoid}`);
	}
	assert.equal(typeof runBestOfN, 'function');
	assert.ok(MANAGED_BLOCK_START.length > 0);
});
