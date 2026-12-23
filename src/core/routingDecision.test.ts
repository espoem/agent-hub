import assert from 'node:assert/strict';
import test from 'node:test';
import {
	DEFAULT_ORCHESTRATION_CONFIG,
	resolveFallbackChain,
	verifyHubConfigAlignment,
} from './orchestrationConfig';
import {
	classifyDomainLocal,
	ModelClassifierBranch,
	resolveRoutingDecision,
} from './routingDecision';
import { loadConfig } from './store';
import { runActiveHealthProbes } from './sync';
import type { HubConfig } from './types';

function tierOf(modelId: string) {
	return DEFAULT_ORCHESTRATION_CONFIG.catalog.models[modelId]?.tier;
}

test('local classifier labels english and czech samples', () => {
	const cases: Array<[string, string]> = [
		['Add CSRF protection and fix session token validation', 'security'],
		['Redesign the settings page layout and button styles', 'ui'],
		['Write a database migration for the users table schema', 'data-migration'],
		['Add a REST endpoint that returns invoice resources', 'backend-api'],
		['Summarize prior art from the documentation research', 'research-docs'],
		['Fix the failing regression test fixture assertions', 'testing'],
		['Migrace databaze a nove sloupce v tabulce uzivatelu', 'data-migration'],
		['Bezpecnostni audit prihlaseni a hesel', 'security'],
	];
	for (const [prompt, expected] of cases) {
		const result = classifyDomainLocal(prompt);
		assert.equal(
			result.label,
			expected,
			`prompt: ${prompt} -> ${result.label} (${result.topScore})`,
		);
	}
});

test('caller domain wins and security raises implementer to capable with trigger', () => {
	const decision = resolveRoutingDecision({
		writes: false,
		prompt: 'Redesign login page layout',
		role: 'implementer',
		roleTier: 'standard',
		domain: 'security',
	});
	assert.equal(decision.domain, 'security');
	assert.equal(decision.domainSource, 'caller');
	assert.equal(decision.tier, 'capable');
	assert.ok(decision.highRiskTriggers.includes('security_sensitive'));
});

test('caller tier wins over domain floor', () => {
	const decision = resolveRoutingDecision({
		writes: false,
		prompt: 'Add CSRF protection',
		role: 'implementer',
		roleTier: 'standard',
		tier: 'cheap',
		domain: 'security',
	});
	assert.equal(decision.tier, 'cheap');
});

test('ui domain raises designer tier floor to standard', () => {
	const decision = resolveRoutingDecision({
		writes: false,
		prompt: 'Redesign the settings page layout and button styles',
		role: 'designer',
		roleTier: 'cheap',
	});
	assert.equal(decision.tier, 'standard');
});

test('local classifier fills missing domain with source recorded', () => {
	const decision = resolveRoutingDecision({
		writes: false,
		prompt: 'Add CSRF protection and fix session token validation',
		role: 'reviewer',
		roleTier: 'capable',
	});
	assert.equal(decision.domain, 'security');
	assert.equal(decision.domainSource, 'local-classifier');
	assert.ok(decision.domainConfidence !== null && decision.domainConfidence >= 0.15);
});

test('pattern rules port archived anti-parallelism and fan-out semantics', () => {
	assert.equal(
		resolveRoutingDecision({ writes: false, prompt: 'hidden tests', evalCmd: 'npm test' }).pattern,
		'best-of-n',
	);
	assert.equal(
		resolveRoutingDecision({
			writes: false,
			prompt: 'step by step plan',
			taskType: 'sequential_plan',
			nodes: [{ owns: ['a.ts'] }, { owns: ['b.ts'] }],
		}).pattern,
		'single',
		'sequential_plan must collapse lanes to single',
	);
	assert.equal(
		resolveRoutingDecision({
			writes: false,
			prompt: 'two lanes',
			nodes: [{ owns: ['a.ts'] }, { owns: ['b.ts'] }],
		}).pattern,
		'lanes',
	);
	assert.equal(
		resolveRoutingDecision({ prompt: 'a fix', role: 'implementer', writes: true }).pattern,
		'builder-verifier',
	);
	assert.equal(
		resolveRoutingDecision({
			writes: false,
			prompt: 'review migration',
			role: 'reviewer',
			roleTier: 'capable',
			highRiskTriggers: ['migration'],
		}).pattern,
		'team-review',
	);
	assert.equal(resolveRoutingDecision({ writes: false, prompt: 'quick lookup' }).pattern, 'single');
});

test('model classifier branch caches, times out fail-open, and trips breaker', async () => {
	let calls = 0;
	const good = new ModelClassifierBranch(async () => {
		calls += 1;
		return 'ui';
	});
	const firstGood = await good.classify('design the page');
	assert.ok(firstGood);
	assert.equal(firstGood.label, 'ui');
	const secondGood = await good.classify('design the page');
	assert.ok(secondGood);
	assert.equal(secondGood.label, 'ui');
	assert.equal(calls, 1, 'second call must come from cache');

	const slow = new ModelClassifierBranch(() => new Promise<string | null>(() => {}), {
		timeoutMs: 20,
	});
	assert.equal(await slow.classify('anything'), null);
	assert.equal(slow.consecutiveFailures, 1);

	let failingCalls = 0;
	let now = 1_000_000;
	const failing = new ModelClassifierBranch(
		async () => {
			failingCalls += 1;
			throw new Error('backend down');
		},
		{ now: () => now, cooldownMs: 60_000, failureThreshold: 3 },
	);
	for (let i = 0; i < 3; i += 1) {
		assert.equal(await failing.classify(`task ${i}`), null);
	}
	assert.equal(failing.breakerOpen, true);
	assert.equal(await failing.classify('task 3'), null);
	assert.equal(failingCalls, 3, 'open breaker must not call the classifier');
	now += 61_000;
	assert.equal(failing.breakerOpen, false);
	assert.equal(await failing.classify('task 4'), null);
	assert.equal(failingCalls, 4, 'half-open trial after cooldown must call once');

	const outOfSet = new ModelClassifierBranch(async () => 'general-coding');
	assert.equal(await outOfSet.classify('something'), null);
	assert.equal(outOfSet.consecutiveFailures, 1);
});

test('tier override reorders fallback chain to requested tier first', () => {
	const base = resolveFallbackChain(DEFAULT_ORCHESTRATION_CONFIG, { roleProfileId: 'scout' });
	const overridden = resolveFallbackChain(DEFAULT_ORCHESTRATION_CONFIG, {
		roleProfileId: 'scout',
		tierOverride: 'capable',
	});
	assert.equal(base.ok, true);
	assert.equal(overridden.ok, true);
	if (!base.ok || !overridden.ok) return;
	const capableInOverride = overridden.chain.filter((c) => tierOf(c.modelId) === 'capable');
	assert.ok(capableInOverride.length > 0, 'capable override must surface capable-tier candidates');
	assert.equal(
		tierOf(overridden.chain[0].modelId),
		'capable',
		'capable candidates must sort before lower tiers',
	);
});

test('agents.json alignment against the TypeScript catalog is clean', () => {
	assert.deepEqual(verifyHubConfigAlignment(loadConfig()), []);
});

test('health probe degrades on open breaker and missing live catalog models', async () => {
	const cfg = {
		defaults: {},
		roleProfiles: {},
		backends: {
			'fake-cli': {
				type: 'cli',
				place: { read: 'host', write: 'vm' },
				harness: 'opencode',
				// `node` exists in every environment this suite runs in; a real
				// agent CLI binary may be absent in CI, which would (correctly)
				// report "unavailable" before the degraded paths under test.
				cmd: 'node',
				args: ['run', '{prompt}'],
				models: ['configured-but-absent-model'],
			},
		},
	} as unknown as HubConfig;

	const breakerOpen = await runActiveHealthProbes(cfg, () => 'open');
	const cliItem = breakerOpen.results.find((r) => r.agentId === 'fake-cli');
	assert.equal(cliItem?.status, 'degraded');
	assert.match(cliItem?.detail ?? '', /Circuit breaker is OPEN/);

	const catalogMissing = await runActiveHealthProbes(
		cfg,
		() => 'closed',
		undefined,
		() => ['some-other-model'],
	);
	const catalogItem = catalogMissing.results.find((r) => r.agentId === 'fake-cli');
	assert.equal(catalogItem?.status, 'degraded');
	assert.match(catalogItem?.detail ?? '', /absent from live catalog/);
});
