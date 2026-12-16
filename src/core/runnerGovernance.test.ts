import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Request, Response } from 'express';
import { handleMcpHttpRequest } from '../transports/mcpServer';
import { forwardMcpJsonRpcToDaemon } from '../transports/stdioProxy';
import { buildRootTaskEnvelope } from './contextFirewall';
import {
	buildApiReasoningPayload,
	buildBackendCliArgs,
	DispatchInvariantError,
	probeLiveCatalogsWithFallback,
	resolveDispatchPlan,
	snapshotGitWorkingTree,
	validateBackendFlagTemplates,
	validateDispatchInvariants,
	verifyWorkingTreeInvariance,
} from './dispatchPlanner';
import {
	ActiveLeaseRegistry,
	assertCanNest,
	DEFAULT_MAX_NESTED_RUNS_PER_TASK,
	MAX_NESTING_DEPTH,
	NESTING_SCOPED_MCP_TOOLS,
} from './nestingLease';
import { DEFAULT_ORCHESTRATION_CONFIG } from './orchestrationConfig';
import {
	evaluatePollJuryVotes,
	hasAuthorCollision,
	parseJurorVote,
	runBlindEvalPanel,
	runIndependentReview,
	selectCrossFamilyCandidates,
	selectDisjointFamilyJurors,
} from './reviewPanel';
import { executeAgent, runRole, runTaskWithIsolation } from './runner';
import { HubStore, loadConfig } from './store';
import { dispatchAndPersistTask } from './taskService';
import type { ExecutionRoute, HubConfig } from './types';

function makeTempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

test('Property matrix: assertCanNest enforces role_type, durable route, read_only, depth < 5, and fan-out cap', () => {
	const depths = [-1, 0, 1, 2, 3, 4, 5, 6];
	const roleTypes = [
		'orchestrator',
		'implementer',
		'planner',
		'verifier',
		'reviewer',
		'juror',
		'scout',
		null,
	];
	const routes: ExecutionRoute[] = ['durable', 'ephemeral', 'inline'];
	const readOnlyFlags = [false, true];
	const descendantCounts = [0, 31, 32, 40];

	for (const depth of depths) {
		for (const roleType of roleTypes) {
			for (const route of routes) {
				for (const readOnly of readOnlyFlags) {
					for (const activeDescendants of descendantCounts) {
						const decision = assertCanNest({
							depth,
							maxDepth: MAX_NESTING_DEPTH,
							roleType,
							route,
							readOnly,
							activeDescendants,
							maxNestedRunsPerTask: DEFAULT_MAX_NESTED_RUNS_PER_TASK,
						});

						const expectedAllowed =
							depth >= 0
							&& depth < MAX_NESTING_DEPTH
							&& !readOnly
							&& roleType === 'orchestrator'
							&& route === 'durable'
							&& activeDescendants < DEFAULT_MAX_NESTED_RUNS_PER_TASK;

						assert.equal(
							decision.allowed,
							expectedAllowed,
							`Mismatch for depth=${depth}, roleType=${String(roleType)}, route=${route}, readOnly=${readOnly}, desc=${activeDescendants}`,
						);

						if (decision.allowed) {
							assert.equal(decision.reason, 'allowed');
							assert.equal(decision.nextDepth, depth + 1);
							assert.equal(decision.childGetsLease, depth + 1 < MAX_NESTING_DEPTH);
						} else {
							assert.equal(decision.errorCode, 'nesting_denied');
							assert.equal(decision.childGetsLease, false);
						}
					}
				}
			}
		}
	}
});

test('ActiveLeaseRegistry hashes tokens via SHA-256, checks TTL/tools, and cascades parent AbortController', () => {
	const registry = new ActiveLeaseRegistry();
	const parentCtrl = new AbortController();
	const childCtrl = new AbortController();

	// Denied for non-orchestrator
	const denied = registry.issueLease({
		rootTaskId: 'task-1',
		taskId: 'task-1',
		workerRunId: 'run-impl',
		depth: 1,
		roleType: 'implementer',
		route: 'durable',
		readOnly: false,
	});
	assert.equal(denied, null);
	assert.equal(registry.size, 0);

	// Issued for orchestrator on durable at depth 1
	const issued = registry.issueLease({
		rootTaskId: 'task-root',
		taskId: 'task-root',
		workerRunId: 'run-orch-1',
		depth: 1,
		roleType: 'orchestrator',
		route: 'durable',
		readOnly: false,
		ttlMs: 60_000,
		nowMs: 1_000_000,
		abortController: parentCtrl,
	});
	assert.ok(issued);
	assert.equal(registry.size, 1);

	// Register child abort handle under parent
	registry.registerAbortHandle('run-child-1', 'run-orch-1', childCtrl);

	// Valid before expiry; raw token not stored on verified lease object
	const verified = registry.validateToken(issued.rawToken, 1_010_000);
	assert.ok(verified);
	assert.equal(verified.workerRunId, 'run-orch-1');
	assert.equal((verified as unknown as Record<string, unknown>).rawToken, undefined);

	// Scoped MCP tools check
	for (const allowedTool of NESTING_SCOPED_MCP_TOOLS) {
		assert.equal(registry.isToolAllowed(verified, allowedTool), true);
	}
	for (const forbiddenTool of ['delegate_agent', 'review_patch', 'review_queue', 'config_read']) {
		assert.equal(registry.isToolAllowed(verified, forbiddenTool), false);
	}

	// Revocation cascades abort to child run
	assert.equal(childCtrl.signal.aborted, false);
	const revoked = registry.revokeLeaseByRunId('run-orch-1', true);
	assert.equal(revoked, true);
	assert.equal(childCtrl.signal.aborted, true);
	assert.equal(registry.validateToken(issued.rawToken, 1_010_000), null);

	// Expiry check
	const expIssued = registry.issueLease({
		rootTaskId: 'task-exp',
		taskId: 'task-exp',
		workerRunId: 'run-exp',
		depth: 2,
		roleType: 'orchestrator',
		route: 'durable',
		readOnly: false,
		ttlMs: 1000,
		nowMs: 10_000,
	});
	assert.ok(expIssued);
	assert.equal(registry.validateToken(expIssued.rawToken, 11_001), null);
});

test('Pre-dispatch invariant checks, declarative CLI flags, and thinking-gated API reasoning payloads', async () => {
	const cfg = structuredClone(loadConfig());

	// 1. Property checks on readOnly write conflicts, disallowed routes, invalid efforts
	assert.throws(
		() =>
			validateDispatchInvariants({
				roleName: 'verifier',
				roleCfg: cfg.roleProfiles.verifier,
				req: { isolate: true },
			}),
		(err: unknown) =>
			err instanceof DispatchInvariantError && err.code === 'read_only_write_conflict',
	);
	assert.throws(
		() =>
			validateDispatchInvariants({
				roleName: 'scout',
				roleCfg: cfg.roleProfiles.scout,
				req: { requireApproval: true },
			}),
		(err: unknown) =>
			err instanceof DispatchInvariantError && err.code === 'read_only_write_conflict',
	);
	assert.throws(
		() =>
			validateDispatchInvariants({
				roleName: 'scout',
				roleCfg: cfg.roleProfiles.scout,
				req: { route: 'durable' },
			}),
		(err: unknown) => err instanceof DispatchInvariantError && err.code === 'invalid_route',
	);
	assert.throws(
		() =>
			validateDispatchInvariants({
				roleName: 'architect',
				roleCfg: cfg.roleProfiles.architect,
				req: { effort: 'turbo' as never },
			}),
		(err: unknown) => err instanceof DispatchInvariantError && err.code === 'invalid_effort',
	);

	// Duplicate model flag validation
	assert.throws(
		() =>
			validateBackendFlagTemplates('bad-backend', {
				...cfg.backends['claude-sub'],
				args: ['--model', 'foo', '{prompt}'],
				modelArgs: ['--model', '{model}'],
			}),
		(err: unknown) => err instanceof DispatchInvariantError && err.code === 'duplicate_model_flag',
	);

	// 2. Declarative CLI argument injection across production backends
	const claudeNonNest = buildBackendCliArgs({
		backendId: 'claude-sub',
		cfg: cfg.backends['claude-sub'],
		prompt: 'check files',
		candidate: { model: 'claude-opus-5-5', runtimeEffort: 'high' },
		readOnly: true,
		canNest: false,
	});
	assert.ok(claudeNonNest.includes('--model'));
	assert.ok(claudeNonNest.includes('claude-opus-5-5'));
	assert.ok(claudeNonNest.includes('--effort'));
	assert.ok(claudeNonNest.includes('--permission-mode'));
	assert.ok(claudeNonNest.includes('plan'));
	assert.ok(claudeNonNest.includes('--strict-mcp-config'));

	const claudeNest = buildBackendCliArgs({
		backendId: 'claude-sub',
		cfg: cfg.backends['claude-sub'],
		prompt: 'plan subtree',
		candidate: { model: 'claude-opus-5-5', runtimeEffort: 'medium' },
		readOnly: false,
		canNest: true,
	});
	assert.equal(claudeNest.includes('--permission-mode'), false);
	assert.equal(claudeNest.includes('--strict-mcp-config'), false);

	const opencodeArgs = buildBackendCliArgs({
		backendId: 'opencode-go',
		cfg: cfg.backends['opencode-go'],
		prompt: 'implement',
		candidate: { model: 'muse-spark-1.3-contributor', runtimeEffort: 'high' },
	});
	assert.deepEqual(opencodeArgs, [
		'run',
		'--model',
		'opencode-go/muse-spark-1.3-contributor',
		'implement',
	]);

	const piArgs = buildBackendCliArgs({
		backendId: 'pi',
		cfg: cfg.backends.pi,
		prompt: 'inspect',
		candidate: { model: 'kimi-k3.1-pro', runtimeEffort: 'low' },
	});
	assert.deepEqual(piArgs, [
		'--print',
		'inspect',
		'--provider',
		'opencode-go',
		'--model',
		'kimi-k3.1-pro',
		'--thinking',
		'low',
	]);

	// Antigravity uses official agy CLI --model flag without custom wrapper flags.
	// No --effort: current agy rejects bare model IDs combined with --effort
	// ("--effort is not supported for model ..."); effort variants are encoded
	// in suffixed model IDs (gemini-4-hydrogen-medium), which the catalog does
	// not yet emit, so the backend declares no effortArgs and agy applies its
	// default effort for the bare model.
	const agyArgs = buildBackendCliArgs({
		backendId: 'antigravity',
		cfg: cfg.backends.antigravity,
		prompt: 'design',
		candidate: { model: 'gemini-4-neon', runtimeEffort: 'high' },
		readOnly: true,
		canNest: false,
	});
	// readOnly runs additionally carry --mode plan so agy cannot write.
	assert.deepEqual(agyArgs, [
		'-p',
		'design',
		'--output-format',
		'text',
		'--model',
		'gemini-4-neon',
		'--mode',
		'plan',
	]);

	// 3. Thinking-gated API reasoning payload (`hy4-flash` has capabilities: [])
	assert.deepEqual(
		buildApiReasoningPayload(DEFAULT_ORCHESTRATION_CONFIG, 'claude-opus-5-5', 'high', 'high'),
		{ reasoning: { effort: 'high' }, reasoning_effort: 'high' },
	);
	assert.deepEqual(
		buildApiReasoningPayload(DEFAULT_ORCHESTRATION_CONFIG, 'hy4-flash', 'high', 'high'),
		{},
	);
	assert.deepEqual(
		buildApiReasoningPayload(DEFAULT_ORCHESTRATION_CONFIG, 'claude-opus-5-5', 'none', 'none'),
		{},
	);

	// 4. runTaskWithIsolation rejects read_only + isolate without spawning or creating worktree
	const s = new HubStore(':memory:');
	try {
		const isoDenied = await runTaskWithIsolation(
			cfg,
			{ role: 'verifier', prompt: 'run tests', contextId: 'ctx-iso-ro', isolate: true },
			{},
			s,
		);
		assert.equal(isoDenied.ok, false);
		assert.equal(isoDenied.escalationReason, 'read_only_invariance_violation');
	} finally {
		s.close();
	}
});

test('Fail-closed no_valid_model_available in production and bounded Layer 2 probe fallback', async () => {
	const s = new HubStore(':memory:');
	try {
		const prodCfg = structuredClone(loadConfig());
		// Disable all production runtimes via excludeModels / empty backends -> must NOT silently fall back to simulator
		const allModelIds = Object.keys(DEFAULT_ORCHESTRATION_CONFIG.catalog.models);
		const plan = resolveDispatchPlan({
			cfgDoc: prodCfg,
			roleProfileId: 'architect',
			excludeModels: allModelIds,
		});
		assert.equal(plan.ok, false);
		assert.equal(plan.allowSimulator, false);
		assert.equal(plan.escalation.reason, 'no_valid_model_available');

		// Full runner fail-closed when all backends for role are excluded (both runRole & dispatchAndPersistTask)
		prodCfg.roleProfiles.architect = {
			...prodCfg.roleProfiles.architect,
			backends: [],
		};
		prodCfg.defaults.runtimeProbeTimeoutMs = 0;
		const roleFailRes = await runRole(
			prodCfg,
			{
				role: 'architect',
				prompt: 'Should fail closed via runRole',
				contextId: 'ctx-no-sim-role',
				exclude_agents: ['antigravity', 'claude-sub', 'pi', 'opencode-go', 'copilot', 'local-llm'],
			},
			{},
			s,
		);
		assert.equal(roleFailRes.ok, false);
		assert.equal(roleFailRes.escalationReason, 'no_valid_model_available');

		const res = await dispatchAndPersistTask(s, prodCfg, {
			role: 'architect',
			prompt: 'Should fail closed without simulator',
			contextId: 'ctx-no-sim',
			sourceHarness: 'mcp',
			excludeAgents: ['antigravity', 'claude-sub', 'pi', 'opencode-go', 'copilot', 'local-llm'],
		});
		assert.equal(res.ok, false);
		assert.equal(res.envelope.kind, 'escalation');
		if (res.envelope.kind === 'escalation') {
			assert.equal(res.envelope.reason, 'no_valid_model_available');
		}

		// Bounded Layer 2 probe fallback on timeout
		const timeoutCfg = structuredClone(loadConfig());
		timeoutCfg.defaults.runtimeProbeTimeoutMs = 20;
		const catalogs = await probeLiveCatalogsWithFallback({
			cfgDoc: timeoutCfg,
			runtimes: ['opencode'],
			store: s,
			catalogProvider: {
				getCatalog: async () => new Promise(() => {}),
			},
		});
		assert.equal(catalogs.opencode, undefined);
		const events = s.queryEvents({ contextId: 'catalog-probe' });
		assert.ok(events.some((e) => e.eventType === 'catalog.probe_fallback'));
	} finally {
		s.close();
	}
});

test('Two-layer read_only Working-Tree Invariance detects dirty git edits without resetting files', async () => {
	const repoDir = makeTempDir('ahub-ro-invariance-');
	const s = new HubStore(':memory:');
	try {
		execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
		execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
		execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
		writeFileSync(join(repoDir, 'tracked.txt'), 'clean\n', 'utf8');
		execFileSync('git', ['add', '.'], { cwd: repoDir });
		execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

		// Baseline helper check
		const base = snapshotGitWorkingTree(repoDir);
		assert.equal(verifyWorkingTreeInvariance(repoDir, base).passed, true);

		// Configure a verifier CLI backend using Node that intentionally mutates the repo
		const cfg: HubConfig = structuredClone(loadConfig());
		const dirtyScript =
			"const fs=require('node:fs'); fs.writeFileSync('dirty.txt','mutated'); console.log('ran');";
		cfg.backends['mock-dirty-verifier'] = {
			type: 'cli',
			harness: 'opencode',
			layer: 'test',
			description: 'Mock verifier that dirties workspace',
			cmd: process.execPath,
			args: ['-e', dirtyScript],
			models: ['muse-spark-1.3-contributor'],
		};

		const res = await executeAgent(
			cfg,
			'mock-dirty-verifier',
			{
				taskId: 'task-ro-violation',
				role: 'verifier',
				prompt: 'verify cleanly',
				cwd: repoDir,
				contextId: 'ctx-ro-violation',
				readOnly: true,
			},
			{},
			s,
		);

		assert.equal(res.ok, false);
		assert.equal(res.escalationReason, 'read_only_invariance_violation');
		assert.equal(res.workingTreeInvariance?.passed, false);
		assert.ok(res.workingTreeInvariance?.dirtyPaths.includes('dirty.txt'));
		// Must NEVER run destructive git reset: file remains present for operator inspection
		assert.equal(existsSync(join(repoDir, 'dirty.txt')), true);
		assert.equal(readFileSync(join(repoDir, 'dirty.txt'), 'utf8'), 'mutated');

		const events = s.queryEvents({ contextId: 'ctx-ro-violation' });
		assert.ok(events.some((e) => e.eventType === 'read_only.violation'));
	} finally {
		s.close();
		rmSync(repoDir, { recursive: true, force: true });
	}
});

test('Cross-family independent_review avoids author collision, re-dispatches on fallback collision, and leaks no identity headers', async () => {
	const cfg = structuredClone(loadConfig());
	const s = new HubStore(':memory:');
	try {
		// Multi-family collision detection (antigravity hosts google + anthropic -> same family collides)
		assert.equal(
			hasAuthorCollision(
				{ model: 'gemini-4-hydrogen', family: 'google', runtime: 'antigravity', tier: 'standard' },
				{ model: 'gemini-4-neon', family: 'google', runtime: 'antigravity', tier: 'capable' },
			),
			true,
		);
		// Single-family runtime (claude-code hosts only anthropic) allows distinct model/tier
		assert.equal(
			hasAuthorCollision(
				{
					model: 'claude-haiku-5-5',
					family: 'anthropic',
					runtime: 'claude-code',
					tier: 'cheap',
				},
				{ model: 'claude-opus-5-5', family: 'anthropic', runtime: 'claude-code', tier: 'capable' },
			),
			false,
		);
		assert.equal(
			hasAuthorCollision(
				{ model: 'claude-opus-5-5', family: 'anthropic', runtime: 'claude-code', tier: 'capable' },
				{ model: 'claude-opus-5-5', family: 'anthropic', runtime: 'claude-code', tier: 'capable' },
			),
			true,
		);
		assert.equal(
			hasAuthorCollision(
				{ model: 'gemini-4-neon', family: 'google', runtime: 'antigravity', tier: 'capable' },
				{ model: 'claude-opus-5-5', family: 'anthropic', runtime: 'claude-code', tier: 'capable' },
			),
			false,
		);

		// Selection excludes Anthropic family when author used claude-opus-5-5
		const crossSel = selectCrossFamilyCandidates({
			cfgDoc: cfg,
			roleProfileId: 'reviewer',
			author: { model: 'claude-opus-5-5', family: 'anthropic', runtime: 'claude-code' },
		});
		assert.equal(crossSel.ok, true);
		if (crossSel.ok) {
			assert.equal(
				crossSel.candidates.some((c) => c.family === 'anthropic'),
				false,
			);
		}

		// Record author provenance for task-author-1
		const authorRun = s.recordWorkerRun({
			taskId: 'task-author-1',
			contextId: 'ctx-rev',
			role: 'implementer',
			agentId: 'claude-sub',
			status: 'completed',
			prompt: 'implement',
		});
		s.recordProvenance({
			workerRunId: authorRun.id,
			taskId: 'task-author-1',
			model: 'claude-opus-5-5',
			family: 'anthropic',
			tier: 'capable',
			effort: 'high',
			runtime: 'claude-code',
			harness: 'claude-code',
			agentId: 'claude-sub',
		});

		const calls: Array<{ agentId: string; prompt: string }> = [];
		const reviewRes = await runIndependentReview({
			cfgDoc: cfg,
			roleCfg: cfg.roleProfiles.reviewer,
			req: {
				role: 'reviewer',
				reviewTargetTaskId: 'task-author-1',
				prompt: 'Review auth fix',
				contextId: 'ctx-rev',
			},
			hooks: {},
			hubStore: s,
			executeCandidate: async (_cfgDoc, agentId, req) => {
				calls.push({ agentId, prompt: req.prompt });
				// First call simulates fallback collision back onto Anthropic
				if (calls.length === 1 && req.strategy === 'council-member') {
					return {
						ok: true,
						handledBy: agentId,
						model: 'claude-opus-5-5',
						modelFamily: 'anthropic',
						text: 'colliding review',
					};
				}
				return {
					ok: true,
					handledBy: agentId,
					text: `Clean finding from ${req.strategy}`,
				};
			},
		});

		assert.equal(reviewRes.ok, true);
		// Must have re-dispatched past the collided candidate and never used "### Pohled #N"
		assert.ok(calls.length >= 2);
		for (const c of calls) {
			assert.equal(/### Pohled #\d+/.test(c.prompt), false);
		}
	} finally {
		s.close();
	}
});

test('PoLL blind_eval jury selects >=3 disjoint families, persists review_rounds, and escalates unresolved_disagreement after 2 rounds', async () => {
	const cfg = structuredClone(loadConfig());
	const s = new HubStore(':memory:');
	try {
		const jurySel = selectDisjointFamilyJurors({
			cfgDoc: cfg,
			roleProfileId: 'juror',
			desiredCount: 4,
		});
		assert.equal(jurySel.ok, true);
		if (jurySel.ok) {
			assert.ok(jurySel.jurors.length >= 3);
			const families = new Set(jurySel.jurors.map((j) => j.family));
			assert.equal(families.size, jurySel.jurors.length);
		}

		// Vote parsing + majority evaluation
		const parsed = parseJurorVote(
			'```json\n{"candidateLabel":"Candidate-B","score":9,"passed":true,"notes":"ok","evidence":[{"filePath":"a.ts","line":10,"finding":"verified"}]}\n```',
		);
		assert.equal(parsed.ok, true);
		const tieEval = evaluatePollJuryVotes([
			{
				jurorId: 'j1',
				runtime: 'claude-code',
				model: 'claude-haiku-5-5',
				family: 'anthropic',
				tier: 'cheap',
				candidateLabel: 'Candidate-A',
				score: 8,
				passed: true,
				notes: '',
			},
			{
				jurorId: 'j2',
				runtime: 'opencode',
				model: 'deepseek-v4.1-flash',
				family: 'deepseek',
				tier: 'cheap',
				candidateLabel: 'Candidate-A',
				score: 3,
				passed: false,
				notes: '',
			},
			{
				jurorId: 'j3',
				runtime: 'antigravity',
				model: 'gemini-4-hydrogen',
				family: 'google',
				tier: 'cheap',
				candidateLabel: 'Candidate-B',
				score: 8,
				passed: true,
				notes: '',
			},
		]);
		assert.equal(tieEval.unresolvedDisagreement, true);

		// Force perpetual 2-candidate split across 2 rounds -> must stop at round 2 and escalate
		let voteIndex = 0;
		const res = await runBlindEvalPanel({
			cfgDoc: cfg,
			roleCfg: cfg.roleProfiles.juror,
			req: {
				taskId: 'task-poll-disagree',
				role: 'juror',
				contextMode: 'blind_eval',
				prompt: 'Compare candidates',
				contextId: 'ctx-poll',
			},
			hooks: {},
			hubStore: s,
			executeCandidate: async (_cfgDoc, agentId, req) => {
				// Confirm Candidate-A/Candidate-B labels in prompt and zero raw worker IDs
				assert.ok(req.prompt.includes('Candidate-A'));
				assert.ok(req.prompt.includes('Candidate-B'));
				assert.equal(req.prompt.includes('task-poll-disagree-cand-'), false);

				const idx = voteIndex % 3;
				voteIndex++;
				// Split 1 pass Candidate-A, 1 pass Candidate-B, 1 fail -> no majority winner
				const label = idx === 1 ? 'Candidate-B' : 'Candidate-A';
				const passed = idx !== 2;
				return {
					ok: true,
					handledBy: agentId,
					text: JSON.stringify({
						candidateLabel: label,
						score: passed ? 8 : 2,
						passed,
						notes: 'tie vote',
						evidence: [{ finding: 'checked hunk' }],
					}),
				};
			},
		});

		assert.equal(res.ok, false);
		assert.equal(res.escalationReason, 'unresolved_disagreement');
		const rounds = s.listReviewRounds({ taskId: 'task-poll-disagree' });
		assert.equal(rounds.length, 2);
		assert.equal(rounds[1].roundIndex, 2);
		assert.equal(rounds[1].status, 'escalated');
		assert.equal(rounds[1].unresolvedDisagreement, true);

		const envelope = buildRootTaskEnvelope({
			task: {
				id: 'task-poll-disagree',
				contextId: 'ctx-poll',
				state: 'failed',
				role: 'juror',
				sourceHarness: 'mcp',
				handledBy: null,
				outputText: res.text,
				diffText: '',
				statusText: res.text,
				pending: null,
				history: [],
				updatedAt: new Date().toISOString(),
			},
			result: res,
			route: 'ephemeral',
			roleType: 'juror',
		});
		assert.equal(envelope.kind, 'escalation');
		if (envelope.kind === 'escalation') {
			assert.equal(envelope.reason, 'unresolved_disagreement');
		}
	} finally {
		s.close();
	}
});

test('HubStore recovers orphaned running worker_runs on startup and tracks recursive descendants', () => {
	const tmpDir = makeTempDir('ahub-crash-rec-');
	const dbPath = join(tmpDir, 'hub.sqlite');
	try {
		const s1 = new HubStore(dbPath);
		const rootRun = s1.startWorkerRun({
			id: 'run-root',
			taskId: 'task-tree-1',
			contextId: 'ctx-tree',
			role: 'orchestrator',
			agentId: 'antigravity',
			route: 'durable',
			depth: 0,
			prompt: 'root orchestrator',
		});
		const childRun = s1.startWorkerRun({
			id: 'run-child',
			taskId: 'task-tree-other',
			parentRunId: rootRun.id,
			contextId: 'ctx-tree',
			role: 'implementer',
			agentId: 'claude-sub',
			route: 'ephemeral',
			depth: 1,
			prompt: 'child worker',
		});
		assert.equal(s1.getWorkerRun(rootRun.id)?.status, 'running');
		assert.equal(s1.countNestedRunsForRootTask('task-tree-1'), 2);
		s1.close();

		// Re-open store simulating daemon restart -> orphaned 'running' rows become 'failed'
		const s2 = new HubStore(dbPath);
		const recoveredRoot = s2.getWorkerRun(rootRun.id);
		const recoveredChild = s2.getWorkerRun(childRun.id);
		assert.equal(recoveredRoot?.status, 'failed');
		assert.ok(recoveredRoot?.stderr.includes('Interrupted by daemon restart'));
		assert.equal(recoveredChild?.status, 'failed');
		s2.close();
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('stdioProxy forwards X-Agent-Hub-Run-Token and handleMcpHttpRequest blocks disallowed lease tools', async () => {
	let capturedHeaders: Record<string, string> = {};
	await forwardMcpJsonRpcToDaemon(
		'http://127.0.0.1:3000',
		{ jsonrpc: '2.0', id: 1, method: 'tools/list' },
		{
			runToken: 'lease-secret-123',
			fetchImpl: (async (_url, init) => {
				capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
				return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [] } }), {
					status: 200,
					headers: { 'content-type': 'application/json' },
				});
			}) as typeof fetch,
		},
	);
	assert.equal(capturedHeaders['X-Agent-Hub-Run-Token'], 'lease-secret-123');

	// Scoped lease blocks calling delegate_agent or review_patch via handleMcpHttpRequest
	const registry = new ActiveLeaseRegistry();
	const issued = registry.issueLease({
		rootTaskId: 'root-mcp',
		taskId: 'root-mcp',
		workerRunId: 'run-mcp-orch',
		depth: 1,
		roleType: 'orchestrator',
		route: 'durable',
		readOnly: false,
	});
	assert.ok(issued);

	let statusCode = 200;
	let jsonBody: Record<string, unknown> = {};
	const fakeReq = {
		body: {
			jsonrpc: '2.0',
			id: 9,
			method: 'tools/call',
			params: { name: 'review_patch', arguments: {} },
		},
	} as unknown as Request;
	const fakeRes = {
		status(code: number) {
			statusCode = code;
			return this;
		},
		json(payload: Record<string, unknown>) {
			jsonBody = payload;
			return this;
		},
	} as unknown as Response;

	await handleMcpHttpRequest(fakeReq, fakeRes, 'http://127.0.0.1:3000', {
		activeLease: issued.lease,
	});
	assert.equal(statusCode, 403);
	assert.equal((jsonBody.error as { code?: number })?.code, -32003);
});
