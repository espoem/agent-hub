import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { executeDagPlan, validateAndPlanDag } from './dag';
import {
	auditLaneWorktree,
	checkLaneFileWrite,
	evaluateStopCheck,
	globsOverlap,
	isWriteDagNode,
	parsePatchTouchedFiles,
	planDagLanes,
	planWaveLanes,
	SHARED_MANIFEST_NAMES,
} from './laneCheck';
import { evaluateHighRiskTriggers } from './policies';
import {
	applyWorkspacePatch,
	cleanupWorkspace,
	collectWorkspaceDiff,
	prepareWorkspace,
} from './sandbox';
import { HubStore, loadConfig } from './store';
import { dispatchAndPersistTask } from './taskService';
import type { DagNodeSpec, ExecutionResult, LaneTaskType } from './types';

function makeTempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function initGitRepo(dir: string): void {
	execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
	execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
	execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
	mkdirSync(join(dir, 'src/a'), { recursive: true });
	mkdirSync(join(dir, 'src/b'), { recursive: true });
	writeFileSync(join(dir, 'src/a/file.ts'), 'export const a = 1;\n', 'utf8');
	writeFileSync(join(dir, 'src/b/file.ts'), 'export const b = 1;\n', 'utf8');
	writeFileSync(join(dir, 'outside.ts'), 'export const out = 0;\n', 'utf8');
	execFileSync('git', ['add', '.'], { cwd: dir });
	execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

async function dagGateWriteRunner(): Promise<ExecutionResult> {
	return {
		ok: true,
		text: 'done',
		changedFiles: ['src/a.ts', 'src/b.ts'],
		diff: 'diff --git a/src/a.ts b/src/a.ts\n@@ -0,0 +1 @@\n+x\n',
	};
}

test('Property matrix: globsOverlap, planWaveLanes, nested manifests, and bugfix/sequential_plan stops', () => {
	const disjointPairs: Array<[string, string]> = [
		['src/a/**', 'src/b/**'],
		['src/{foo,bar}/*.ts', 'src/baz/*.ts'],
		['packages/web/src/**', 'packages/api/src/**'],
		['docs/*.md', 'src/**/*.ts'],
	];
	for (const [a, b] of disjointPairs) {
		assert.equal(globsOverlap(a, b), false, `Expected disjoint: ${a} vs ${b}`);
	}

	const overlappingPairs: Array<[string, string]> = [
		['src/**/*.ts', 'src/a/index.ts'],
		['src/{a,b}/*', 'src/b/file.ts'],
		['src/[ab]/*.ts', 'src/a/*.ts'],
		['**', 'src/foo.ts'],
		['src/core', 'src/core/store.ts'],
	];
	for (const [a, b] of overlappingPairs) {
		assert.equal(globsOverlap(a, b), true, `Expected overlap: ${a} vs ${b}`);
	}

	// Reject negations, traversal, absolute paths, and shared root/nested manifests
	for (const badGlob of ['!src/secret.ts', '../outside/**', '/etc/passwd', '']) {
		const res = planWaveLanes({
			taskType: 'feature',
			lanes: [
				{ id: 'l1', owns: [badGlob] },
				{ id: 'l2', owns: ['src/other/**'] },
			],
		});
		assert.equal(res.ok, false, `Expected invalid owns rejection for "${badGlob}"`);
	}

	// Nested monorepo manifest lockfile detection (`packages/*/package.json` vs `**/package.json`)
	for (const manifest of [SHARED_MANIFEST_NAMES[0]!, 'bun.lock']) {
		const nestedCollision = planWaveLanes({
			taskType: 'feature',
			lanes: [
				{ id: 'l1', owns: [`packages/app-a/${manifest}`] },
				{ id: 'l2', owns: [`packages/**/${manifest}`] },
			],
		});
		assert.equal(nestedCollision.ok, false, `Expected nested manifest collision for ${manifest}`);
	}

	// Anti-parallelism matrix over taskTypes
	const taskTypes: LaneTaskType[] = ['feature', 'refactor', 'bugfix', 'sequential_plan'];
	for (const taskType of taskTypes) {
		const res = planWaveLanes({
			taskType,
			lanes: [
				{ id: 'l1', owns: ['src/a/**'] },
				{ id: 'l2', owns: ['src/b/**'] },
			],
		});
		const expectedOk = taskType === 'feature' || taskType === 'refactor';
		assert.equal(res.ok, expectedOk, `Unexpected planWaveLanes result for taskType=${taskType}`);
	}

	// Same-wave dependsOn and self-dependency rejection
	const depSameWave = planWaveLanes({
		taskType: 'feature',
		lanes: [
			{ id: 'l1', owns: ['src/a/**'] },
			{ id: 'l2', owns: ['src/b/**'], dependsOn: ['l1'] },
		],
	});
	assert.equal(depSameWave.ok, false);
});

test('planDagLanes enforces write-node classification (review_only exempt), shared_cwd_parallel_writes, and whole-DAG root manifest cap', () => {
	const cfg = loadConfig();

	// Non-isolated `architect` + isolated `implementer` in same wave: ONLY 1 write node -> allowed
	const nodesMixed: DagNodeSpec[] = [
		{
			id: 'arch-review',
			title: 'Arch review',
			role: 'architect',
			prompt: 'review',
			dependsOn: [],
		},
		{
			id: 'impl-a',
			title: 'Implement A',
			role: 'implementer',
			prompt: 'implement',
			dependsOn: [],
			isolate: true,
			owns: ['src/a/**'],
		},
	];
	assert.equal(isWriteDagNode(nodesMixed[0]!, cfg.roleProfiles.architect), false);
	assert.equal(isWriteDagNode(nodesMixed[1]!, cfg.roleProfiles.implementer), true);
	const mixedPlan = validateAndPlanDag(nodesMixed, { taskType: 'feature', cfg });
	assert.equal(mixedPlan.waves.length, 1);

	// Shared-cwd parallel writes (`isolate: false` on two write nodes in same wave) -> fail closed
	const sharedCwdRes = planDagLanes({
		taskType: 'feature',
		cfg,
		waves: [['w1', 'w2']],
		nodes: [
			{
				id: 'w1',
				title: 'Writer 1',
				role: 'implementer',
				prompt: 'w1',
				dependsOn: [],
				isolate: false,
				owns: ['src/a/**'],
			},
			{
				id: 'w2',
				title: 'Writer 2',
				role: 'implementer',
				prompt: 'w2',
				dependsOn: [],
				isolate: true,
				owns: ['src/b/**'],
			},
		],
	});
	assert.equal(sharedCwdRes.ok, false);
	assert.ok(sharedCwdRes.errors.some((e) => e.includes('shared_cwd_parallel_writes')));

	// Whole-DAG root lockfile ownership cap across sequential waves -> fail closed
	const multiWaveLockfile = planDagLanes({
		taskType: 'feature',
		cfg,
		waves: [['w1'], ['w2']],
		nodes: [
			{
				id: 'w1',
				title: 'Wave 1 edit package.json',
				role: 'implementer',
				prompt: 'edit 1',
				dependsOn: [],
				isolate: true,
				owns: ['package.json'],
			},
			{
				id: 'w2',
				title: 'Wave 2 edit package.json',
				role: 'implementer',
				prompt: 'edit 2',
				dependsOn: ['w1'],
				isolate: true,
				owns: ['package.json'],
			},
		],
	});
	assert.equal(multiWaveLockfile.ok, false);
	assert.ok(multiWaveLockfile.errors.some((e) => e.includes('package.json')));
});

test('auditLaneWorktree & sandbox catch sneaky git commits, escaping symlinks, path traversal, and mode 120000 patches', () => {
	const repoDir = makeTempDir('ahub-lane-audit-');
	const outsideFile = join(repoDir, 'host-secret.txt');
	try {
		initGitRepo(repoDir);
		const ws = prepareWorkspace(repoDir, 'worktree');
		try {
			assert.ok(ws.baseCommit && ws.baseCommit.length === 40);

			// 1. In-scope edit passes
			writeFileSync(join(ws.workDir, 'src/a/file.ts'), 'export const a = 2;\n', 'utf8');
			const okAudit = auditLaneWorktree({
				laneId: 'lane-a',
				owns: ['src/a/**'],
				workDir: ws.workDir,
				baseCommit: ws.baseCommit,
			});
			assert.equal(okAudit.ok, true);
			assert.equal(collectWorkspaceDiff(ws).changedFiles.includes('src/a/file.ts'), true);

			// 2. Sneaky `git commit` touching out-of-scope file advances HEAD but MUST STILL BE CAUGHT against ws.baseCommit!
			writeFileSync(join(ws.workDir, 'outside.ts'), 'export const sneaky = true;\n', 'utf8');
			execFileSync('git', ['add', 'outside.ts'], { cwd: ws.workDir });
			execFileSync('git', ['commit', '-m', 'sneaky out-of-scope commit'], {
				cwd: ws.workDir,
				stdio: 'ignore',
			});

			const caughtCommitAudit = auditLaneWorktree({
				laneId: 'lane-a',
				owns: ['src/a/**'],
				workDir: ws.workDir,
				baseCommit: ws.baseCommit,
			});
			assert.equal(caughtCommitAudit.ok, false);
			assert.ok(caughtCommitAudit.violations.includes('outside.ts'));

			// 3. Symlink escape inside owned path pointing outside workDir -> caught by canonical check
			writeFileSync(outsideFile, 'secret\n', 'utf8');
			symlinkSync(outsideFile, join(ws.workDir, 'src/a/escape-link.txt'));
			const symlinkWriteCheck = checkLaneFileWrite({
				owns: ['src/a/**'],
				targetFile: 'src/a/escape-link.txt',
				repoRoot: ws.workDir,
			});
			assert.equal(symlinkWriteCheck.ok, false);

			const symlinkAudit = auditLaneWorktree({
				laneId: 'lane-a',
				owns: ['src/a/**'],
				workDir: ws.workDir,
				baseCommit: ws.baseCommit,
			});
			assert.equal(symlinkAudit.ok, false);
			assert.ok(symlinkAudit.violations.some((v) => v.includes('symlink escape')));
		} finally {
			cleanupWorkspace(ws);
		}

		// 4. applyWorkspacePatch rejects path traversal, symlink mode 120000, and out-of-scope allowedOwns
		const symlinkPatch = [
			'diff --git a/src/a/link b/src/a/link',
			'new file mode 120000',
			'--- /dev/null',
			'+++ b/src/a/link',
			'@@ -0,0 +1 @@',
			'+/etc/passwd',
		].join('\n');
		assert.equal(parsePatchTouchedFiles(symlinkPatch).hasSymlinkMode, true);
		const blockedSymlink = applyWorkspacePatch(repoDir, symlinkPatch, 'worktree', {
			allowedOwns: ['src/a/**'],
		});
		assert.equal(blockedSymlink.ok, false);
		assert.equal(blockedSymlink.errorCode, 'lane_ownership_violation');

		const outOfScopePatch = [
			'diff --git a/outside.ts b/outside.ts',
			'--- a/outside.ts',
			'+++ b/outside.ts',
			'@@ -1 +1 @@',
			'-export const out = 0;',
			'+export const out = 99;',
		].join('\n');
		const blockedOwns = applyWorkspacePatch(repoDir, outOfScopePatch, 'worktree', {
			allowedOwns: ['src/a/**'],
		});
		assert.equal(blockedOwns.ok, false);
		assert.equal(blockedOwns.errorCode, 'lane_ownership_violation');
	} finally {
		rmSync(repoDir, { recursive: true, force: true });
	}
});

test('hub-created node_modules symlink in isolated worktree never poisons diff or lane audit', () => {
	const repoDir = makeTempDir('ahub-lane-heavy-symlink-');
	try {
		execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
		execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
		execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
		writeFileSync(join(repoDir, '.gitignore'), 'node_modules/\n', 'utf8');
		writeFileSync(join(repoDir, 'tracked.txt'), 'tracked\n', 'utf8');
		execFileSync('git', ['add', '.'], { cwd: repoDir });
		execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
		mkdirSync(join(repoDir, 'node_modules'));
		writeFileSync(join(repoDir, 'node_modules', 'dummy.txt'), 'dummy\n', 'utf8');

		const ws = prepareWorkspace(repoDir, 'worktree');
		try {
			assert.equal(lstatSync(join(ws.workDir, 'node_modules')).isSymbolicLink(), true);
			writeFileSync(join(ws.workDir, 'probe.txt'), 'dag probe\n', 'utf8');

			// Live order: diff collection runs before the DAG lane audit.
			const collected = collectWorkspaceDiff(ws);
			assert.deepEqual(collected.changedFiles, ['probe.txt']);
			assert.equal(collected.diff.includes('node_modules'), false);
			assert.equal(collected.diff.includes('120000'), false);

			const okAudit = auditLaneWorktree({
				laneId: 'dag-probe',
				owns: ['probe.txt'],
				workDir: ws.workDir,
				baseCommit: ws.baseCommit,
			});
			assert.equal(okAudit.ok, true);
			assert.equal(okAudit.checked, 1);

			// Negative control: a real out-of-lane write is still caught.
			writeFileSync(join(ws.workDir, 'outside.txt'), 'outside\n', 'utf8');
			const badAudit = auditLaneWorktree({
				laneId: 'dag-probe',
				owns: ['probe.txt'],
				workDir: ws.workDir,
				baseCommit: ws.baseCommit,
			});
			assert.equal(badAudit.ok, false);
			assert.ok(badAudit.violations.includes('outside.txt'));
		} finally {
			cleanupWorkspace(ws);
		}
	} finally {
		rmSync(repoDir, { recursive: true, force: true });
	}
});

test('executeDagPlan blocks completion when medium+ writes have no fresh verifier, and completes with one', async () => {
	const s = new HubStore(':memory:');
	try {
		const cfg = structuredClone(loadConfig());
		const runner = dagGateWriteRunner;
		const nodes = [
			{
				id: 'w1',
				title: 'Write both files',
				role: 'implementer',
				prompt: 'write',
				dependsOn: [],
				isolate: true,
				owns: ['src/**'],
			},
		];

		const blocked = await executeDagPlan(
			s,
			cfg,
			{
				objective: 'Ungated writes test',
				taskType: 'feature',
				contextId: 'ctx-dag-gate-blocked',
				abortOnFailure: false,
				nodes,
			},
			runner,
		);
		assert.equal(blocked.status, 'failed');
		assert.equal(blocked.escalationReason, 'verifier_required');
		assert.ok(
			s
				.queryEvents({ contextId: 'ctx-dag-gate-blocked' })
				.some((e) => e.eventType === 'dag.verifier_required'),
		);

		// A completed verifier node in a later wave than the writer satisfies the gate.
		const gated = await executeDagPlan(
			s,
			cfg,
			{
				objective: 'Gated writes test',
				taskType: 'feature',
				contextId: 'ctx-dag-gate-ok',
				abortOnFailure: false,
				nodes: [
					...nodes,
					{
						id: 'v1',
						title: 'Verify writes',
						role: 'verifier',
						prompt: 'verify',
						dependsOn: ['w1'],
						isolate: false,
						owns: [],
					},
				],
			},
			async (req) =>
				req.role === 'verifier'
					? { ok: true, text: 'verified', changedFiles: [], diff: '' }
					: runner(),
		);
		assert.equal(gated.status, 'completed');
	} finally {
		s.close();
	}
});

test('evaluateStopCheck requires verifier run strictly newer than latest write and ignores VERIFIER_PASSED env', () => {
	const s = new HubStore(':memory:');
	const prevEnv = process.env.VERIFIER_PASSED;
	try {
		process.env.VERIFIER_PASSED = '1'; // Must NEVER bypass authoritative SQLite check

		const bigDiff = Array.from({ length: 35 }, (_, i) => `+const line${i} = ${i};`).join('\n');
		const files = ['src/a.ts', 'src/b.ts'];

		// 1. Write run with NO verifier -> fail closed (`verifier_required`)
		s.db
			.prepare(`
        INSERT INTO worker_runs (id, task_id, context_id, role, agent_id, route, context_mode, depth, hop, status, prompt, exit_code, duration_ms, created_at)
        VALUES ('w1', 'task-stop', 'ctx-stop', 'implementer', 'claude-sub', 'ephemeral', 'decision_context', 0, 0, 'completed', 'p', 0, 10, '2026-12-07T10:00:00.000Z')
      `)
			.run();
		const missingVer = evaluateStopCheck({
			store: s,
			taskId: 'task-stop',
			diffText: bigDiff,
			changedFiles: files,
		});
		assert.equal(missingVer.ok, false);
		assert.equal(missingVer.verifierFresh, false);

		// 2. Old verifier BEFORE later write -> still stale (`verifierFresh: false`)
		s.db
			.prepare(`
        INSERT INTO worker_runs (id, task_id, context_id, role, agent_id, route, context_mode, depth, hop, status, prompt, exit_code, duration_ms, created_at)
        VALUES ('v-old', 'task-stop', 'ctx-stop', 'verifier', 'claude-sub', 'ephemeral', 'independent_review', 0, 0, 'completed', 'v', 0, 10, '2026-12-07T09:59:00.000Z')
      `)
			.run();
		const staleVer = evaluateStopCheck({
			store: s,
			taskId: 'task-stop',
			diffText: bigDiff,
			changedFiles: files,
		});
		assert.equal(staleVer.ok, false);

		// 3. Fresh passing verifier AFTER write -> passes
		s.db
			.prepare(`
        INSERT INTO worker_runs (id, task_id, context_id, role, agent_id, route, context_mode, depth, hop, status, prompt, exit_code, duration_ms, created_at)
        VALUES ('v-fresh', 'task-stop', 'ctx-stop', 'verifier', 'claude-sub', 'ephemeral', 'independent_review', 0, 0, 'completed', 'v', 0, 10, '2026-12-07T10:01:00.000Z')
      `)
			.run();
		const freshVer = evaluateStopCheck({
			store: s,
			taskId: 'task-stop',
			diffText: bigDiff,
			changedFiles: files,
		});
		assert.equal(freshVer.ok, true);
		assert.equal(freshVer.verifierFresh, true);

		// 4. Read-only role exempt
		assert.equal(
			evaluateStopCheck({
				store: s,
				taskId: 'task-none',
				diffText: bigDiff,
				changedFiles: files,
				roleReadOnly: true,
			}).ok,
			true,
		);
	} finally {
		if (prevEnv === undefined) delete process.env.VERIFIER_PASSED;
		else process.env.VERIFIER_PASSED = prevEnv;
		s.close();
	}
});

test('evaluateHighRiskTriggers & Pattern 5 auto-escalation fail closed cleanly without re-entrancy', async () => {
	// Prompt words alone without paths/diff/explicit flags do NOT false-trigger
	const promptOnly = evaluateHighRiskTriggers({
		phase: 'pre_dispatch',
		targetFiles: ['README.md'],
	});
	assert.equal(promptOnly.triggered, false);

	// Deterministic triggers cover path categories + >300 lines + >5 files + unresolvedDisagreement
	const bigDiff = Array.from({ length: 305 }, (_, i) => `+line ${i}`).join('\n');
	const fullRisk = evaluateHighRiskTriggers({
		phase: 'post_diff',
		changedFiles: [
			'src/core/auth/jwt.ts',
			'src/core/types.ts',
			'src/core/migrations/001.sql',
			'docs/adr/0002.md',
			'src/ui/App.tsx',
			'src/extra.ts',
		],
		diffText: bigDiff,
		unresolvedDisagreement: true,
	});
	const ids = new Set(fullRisk.triggers.map((t) => t.id));
	assert.equal(fullRisk.triggered, true);
	assert.equal(fullRisk.recommendedPattern, 'team_of_reviewers');
	for (const expected of [
		'security_sensitive',
		'public_contract',
		'migration',
		'architectural',
		'ui_cli_behavior_change',
		'broad_scope',
		'modified_files_exceeded',
		'diff_lines_exceeded',
		'unresolved_disagreement',
	] as const) {
		assert.ok(ids.has(expected), `Missing expected trigger ${expected}`);
	}

	// Integration: high-risk write task with unavailable Pattern 5 reviewers fails closed to high_risk_gate
	const s = new HubStore(':memory:');
	try {
		const cfg = structuredClone(loadConfig());
		cfg.roleProfiles.implementer = {
			...cfg.roleProfiles.implementer,
			backends: ['local-simulator'],
			isolate: true,
			requireApproval: false,
		};
		// Exclude all production reviewers so Pattern 5 fails closed (`no_valid_model_available` -> `high_risk_gate`)
		cfg.roleProfiles.reviewer = {
			...cfg.roleProfiles.reviewer,
			members: [],
			backends: [],
			synthesizer: [],
		};
		cfg.defaults.runtimeProbeTimeoutMs = 0;

		const out = await dispatchAndPersistTask(s, cfg, {
			role: 'implementer',
			prompt: 'Update auth flow',
			contextId: 'ctx-p5-failclosed',
			sourceHarness: 'mcp',
			isolate: true,
			highRiskTriggers: ['security_sensitive'],
		});

		assert.equal(out.ok, false);
		assert.equal(out.task.state, 'input-required');
		assert.equal(out.envelope.kind, 'escalation');
		if (out.envelope.kind === 'escalation') {
			assert.equal(out.envelope.reason, 'high_risk_gate');
		}
	} finally {
		s.close();
	}
});

test('dispatchAndPersistTask blocks direct completion on a medium diff without verifier evidence', async () => {
	const dir = makeTempDir('ahub-dispatch-medium-');
	initGitRepo(dir);
	const s = new HubStore(':memory:');
	try {
		const cfg = structuredClone(loadConfig());
		cfg.roleProfiles.implementer = {
			...cfg.roleProfiles.implementer,
			backends: ['local-simulator'],
			isolate: true,
			requireApproval: false,
		};
		// No verifier profile: nothing can chain a fresh verifier pass, so the
		// stop-check re-evaluation must keep failing and block completion.
		delete cfg.roleProfiles.verifier;
		cfg.defaults.runtimeProbeTimeoutMs = 0;

		const blocked = await dispatchAndPersistTask(s, cfg, {
			role: 'implementer',
			prompt: 'medium-diff-fixture: build two modules',
			cwd: dir,
			contextId: 'ctx-medium-blocked',
			sourceHarness: 'mcp',
			isolate: true,
			requireApproval: false,
			autoVerify: true,
			allowSimulator: true,
		});
		assert.equal(blocked.ok, false);
		assert.equal(blocked.result.ok, false);
		assert.equal(blocked.task.state, 'failed');
		assert.equal(blocked.result.stopCheck?.required, true);
		assert.equal(blocked.result.stopCheck?.ok, false);
		assert.match(blocked.result.stopCheck?.reason ?? '', /verifier_required/);
		const events = s.queryEvents({ contextId: 'ctx-medium-blocked' });
		assert.ok(
			events.some((e) => e.eventType === 'policy.verifier_blocked'),
			'expected a policy.verifier_blocked event',
		);

		// Explicit opt-out: the same medium diff completes when autoVerify is off.
		const allowed = await dispatchAndPersistTask(s, cfg, {
			role: 'implementer',
			prompt: 'medium-diff-fixture: build two modules',
			cwd: dir,
			contextId: 'ctx-medium-allowed',
			sourceHarness: 'mcp',
			isolate: true,
			requireApproval: false,
			autoVerify: false,
			allowSimulator: true,
		});
		assert.equal(allowed.ok, true);
	} finally {
		s.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test('executeDagPlan rejects overlapping waves pre-spawn and rolls back post-lane violations', async () => {
	const s = new HubStore(':memory:');
	try {
		const cfg = structuredClone(loadConfig());

		// 1. Overlapping wave rejected BEFORE running any worker
		let spawned = 0;
		await assert.rejects(
			() =>
				executeDagPlan(
					s,
					cfg,
					{
						objective: 'Overlapping lanes test',
						taskType: 'feature',
						nodes: [
							{
								id: 'a',
								title: 'Lane A',
								role: 'implementer',
								prompt: 'a',
								dependsOn: [],
								isolate: true,
								owns: ['src/core/**'],
							},
							{
								id: 'b',
								title: 'Lane B',
								role: 'implementer',
								prompt: 'b',
								dependsOn: [],
								isolate: true,
								owns: ['src/core/store.ts'],
							},
						],
					},
					async () => {
						spawned++;
						return { ok: true, text: 'should never run' };
					},
				),
			/overlapping ownership/i,
		);
		assert.equal(spawned, 0);

		// 2. Post-lane violation triggers lane.audit_violation + escalationReason: lane_ownership_violation + rollback
		const run = await executeDagPlan(
			s,
			cfg,
			{
				objective: 'Out of scope edit test',
				taskType: 'feature',
				abortOnFailure: true,
				nodes: [
					{
						id: 'lane-a',
						title: 'Lane A',
						role: 'implementer',
						prompt: 'a',
						dependsOn: [],
						isolate: true,
						owns: ['src/a/**'],
					},
					{
						id: 'lane-b',
						title: 'Lane B',
						role: 'implementer',
						prompt: 'b',
						dependsOn: [],
						isolate: true,
						owns: ['src/b/**'],
					},
				],
			},
			async (req) => ({
				ok: true,
				text: 'done',
				changedFiles: req.allowedOwns?.includes('src/a/**')
					? ['src/a/ok.ts', 'src/forbidden.ts']
					: ['src/b/ok.ts'],
			}),
		);

		assert.equal(run.status, 'rolled-back');
		assert.equal(run.escalationReason, 'lane_ownership_violation');
		const failedNode = run.nodeResults.find((n) => n.nodeId === 'lane-a');
		assert.equal(failedNode?.escalationReason, 'lane_ownership_violation');
		assert.deepEqual(failedNode?.laneViolations, ['src/forbidden.ts']);
		const events = s.queryEvents({ contextId: run.contextId });
		assert.ok(events.some((e) => e.eventType === 'lane.audit_violation'));
	} finally {
		s.close();
	}
});
