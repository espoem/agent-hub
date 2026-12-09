import assert from 'node:assert/strict';
import test from 'node:test';
import {
	compileMetricMatcher,
	extractMetricFromOutput,
	parseEvalCommand,
	rankBestOfNCandidates,
	runBestOfN,
	scrubEvalEnv,
	validateBestOfNConfig,
} from './bestOfN';
import { normalizeSandboxConfig } from './sandbox';
import { HubStore, loadConfig } from './store';
import type { BestOfNCandidateScore } from './types';

test('validateBestOfNConfig enforces --eval syntax, N bounds (2..5 / allowLarge 20), ReDoS guard, and timeout cap', () => {
	// Missing or invalid shell syntax evalCmd rejected
	assert.equal(validateBestOfNConfig({ prompt: 'fix bug', evalCmd: '' }).ok, false);
	assert.equal(validateBestOfNConfig({ prompt: 'fix bug', evalCmd: 'if then fi (' }).ok, false);

	// N bounds without allowLarge
	assert.equal(validateBestOfNConfig({ prompt: 'fix', evalCmd: 'true', n: 1 }).ok, false);
	assert.equal(validateBestOfNConfig({ prompt: 'fix', evalCmd: 'true', n: 6 }).ok, false);
	assert.equal(validateBestOfNConfig({ prompt: 'fix', evalCmd: 'true', n: 3 }).ok, true);
	assert.equal(validateBestOfNConfig({ prompt: 'fix', evalCmd: 'true', n: 5 }).ok, true);

	// N bounds with allowLarge (up to 20)
	assert.equal(
		validateBestOfNConfig({ prompt: 'fix', evalCmd: 'true', n: 8, allowLarge: true }).ok,
		true,
	);
	assert.equal(
		validateBestOfNConfig({ prompt: 'fix', evalCmd: 'true', n: 21, allowLarge: true }).ok,
		false,
	);

	// Timeout bounds (100..300000ms)
	assert.equal(
		validateBestOfNConfig({ prompt: 'fix', evalCmd: 'true', evalTimeoutMs: 500_000 }).ok,
		false,
	);

	// ReDoS nested quantifier guard & long regex rejection
	const redosRes = validateBestOfNConfig({
		prompt: 'fix',
		evalCmd: 'true',
		metricRegex: '(a+)+$',
	});
	assert.equal(redosRes.ok, false);
	assert.equal(
		validateBestOfNConfig({ prompt: 'fix', evalCmd: 'true', metricRegex: 'a'.repeat(125) }).ok,
		false,
	);

	const validWithRegex = validateBestOfNConfig({
		prompt: 'fix',
		evalCmd: 'npm test',
		metricRegex: 'score=([0-9.]+)',
	});
	assert.equal(validWithRegex.ok, true);
	if (validWithRegex.ok) {
		assert.equal(
			extractMetricFromOutput('noise\nscore=94.5\ndone', validWithRegex.metricRegex),
			94.5,
		);
	}

	// parseEvalCommand supports direct argv and && chains while rejecting shell injection vectors
	const chained = parseEvalCommand('npm run lint && npm test');
	assert.equal(chained.ok, true);
	if (chained.ok) {
		assert.deepEqual(chained.steps, [
			{ bin: 'npm', args: ['run', 'lint'] },
			{ bin: 'npm', args: ['test'] },
		]);
	}
	assert.equal(parseEvalCommand('npm test; rm -rf /').ok, false);
	assert.equal(parseEvalCommand('sh -c "echo hi"').ok, false);
	assert.equal(parseEvalCommand('echo "$(whoami)"').ok, false);
	assert.equal(parseEvalCommand('npm test | cat').ok, false);
	assert.equal(parseEvalCommand('echo "unclosed').ok, false);

	// compileMetricMatcher supports anchored signed decimals without RegExp injection
	const anchored = compileMetricMatcher('^latency:([+-]?[0-9.]+)ms$');
	assert.equal(anchored.ok, true);
	if (anchored.ok) {
		assert.equal(extractMetricFromOutput('ok\nlatency:-12.5ms\ndone', anchored.matcher), -12.5);
		assert.equal(extractMetricFromOutput('prefix latency:-12.5ms', anchored.matcher), null);
	}
});

test('scrubEvalEnv removes tokens/API keys and rankBestOfNCandidates ranks passing -> metric -> diffLines -> duration', () => {
	const clean = scrubEvalEnv({
		PATH: '/usr/bin',
		AGENT_HUB_TOKEN: 'secret-root',
		AGENT_HUB_RUN_TOKEN: 'secret-lease',
		OPENROUTER_API_KEY: 'sk-or-secret',
		MY_APP_SECRET: 'hidden',
		HOME: '/tmp',
	});
	assert.equal(clean.PATH, '/usr/bin');
	assert.equal(clean.AGENT_HUB_TOKEN, undefined);
	assert.equal(clean.AGENT_HUB_RUN_TOKEN, undefined);
	assert.equal(clean.OPENROUTER_API_KEY, undefined);
	assert.equal(clean.MY_APP_SECRET, undefined);

	const raw: BestOfNCandidateScore[] = [
		{
			rank: 0,
			id: 'try-1',
			agentId: 'a1',
			workDir: '/tmp/1',
			passed: false,
			exitCode: 1,
			metric: 99,
			diffLines: 5,
			durationMs: 100,
		},
		{
			rank: 0,
			id: 'try-2',
			agentId: 'a2',
			workDir: '/tmp/2',
			passed: true,
			exitCode: 0,
			metric: 80,
			diffLines: 40,
			durationMs: 200,
		},
		{
			rank: 0,
			id: 'try-3',
			agentId: 'a3',
			workDir: '/tmp/3',
			passed: true,
			exitCode: 0,
			metric: 95,
			diffLines: 60,
			durationMs: 300,
		},
	];
	const higher = rankBestOfNCandidates(raw, true);
	assert.deepEqual(
		higher.map((c) => c.id),
		['try-3', 'try-2', 'try-1'],
	);
	assert.equal(higher[0]?.rank, 1);

	const lower = rankBestOfNCandidates(raw, false);
	assert.deepEqual(
		lower.map((c) => c.id),
		['try-2', 'try-3', 'try-1'],
	);
});

test('runBestOfN executes deterministic candidates, ranks winner, cleans losers, and stages review_patch approval', async () => {
	const s = new HubStore(':memory:');
	try {
		const cfg = structuredClone(loadConfig());
		cfg.roleProfiles.implementer = {
			...cfg.roleProfiles.implementer,
			backends: ['local-simulator'],
		};

		const outcome = await runBestOfN(
			s,
			cfg,
			{
				prompt: 'Optimize cache lookup',
				evalCmd: 'echo "score=42"',
				n: 3,
				metricRegex: 'score=([0-9]+)',
				higherIsBetter: true,
				requireApproval: true,
				allowSimulator: true,
			},
			{
				candidateRunner: async ({ candidateId }) => ({
					ok: true,
					text: `done ${candidateId}`,
					diff:
						candidateId === 'try-2'
							? 'diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-old\n+new2\n'
							: 'diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1,2 @@\n+line1\n+line2\n',
					changedFiles: ['x.ts'],
				}),
				evalRunner: async ({ workDir }) => {
					const isTry2 = workDir.endsWith('try-2');
					return {
						passed: true,
						exitCode: 0,
						output: isTry2 ? 'score=100' : 'score=50',
						durationMs: isTry2 ? 120 : 80,
					};
				},
			},
		);

		assert.equal(outcome.ok, true);
		assert.equal(outcome.result.winner?.id, 'try-2');
		assert.equal(outcome.result.winner?.metric, 100);
		assert.equal(outcome.task?.state, 'input-required');
		assert.equal(outcome.envelope.kind, 'escalation');
		if (outcome.envelope.kind === 'escalation') {
			assert.equal(outcome.envelope.reason, 'patch_approval');
		}
	} finally {
		s.close();
	}
});

test('runBestOfN fails closed with eval_sandbox_unavailable when OS sandbox resolves to none', async () => {
	const s = new HubStore(':memory:');
	const prev = process.env.AGENT_HUB_ALLOW_UNSANDBOXED_EVAL;
	try {
		delete process.env.AGENT_HUB_ALLOW_UNSANDBOXED_EVAL;
		const cfg = structuredClone(loadConfig());
		cfg.defaults.sandbox = 'none';
		cfg.defaults.sandboxConfig = {
			...normalizeSandboxConfig(cfg.defaults.sandboxConfig),
			defaultMode: 'none',
			autoPreference: [],
		};
		cfg.roleProfiles.implementer = {
			...cfg.roleProfiles.implementer,
			backends: ['local-simulator'],
		};

		const outcome = await runBestOfN(s, cfg, {
			prompt: 'Try unsandboxed eval',
			evalCmd: 'echo ok',
			n: 2,
			allowSimulator: true,
		});

		assert.equal(outcome.ok, false);
		assert.equal(outcome.result.escalationReason, 'eval_sandbox_unavailable');
		assert.equal(outcome.envelope.kind, 'escalation');
		if (outcome.envelope.kind === 'escalation') {
			assert.equal(outcome.envelope.reason, 'eval_sandbox_unavailable');
		}
	} finally {
		if (prev === undefined) delete process.env.AGENT_HUB_ALLOW_UNSANDBOXED_EVAL;
		else process.env.AGENT_HUB_ALLOW_UNSANDBOXED_EVAL = prev;
		s.close();
	}
});
