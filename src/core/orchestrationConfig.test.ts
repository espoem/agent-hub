import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { HARNESS_IDS, HarnessIdSchema, RUNTIME_IDS, RuntimeIdSchema } from './errors';
import {
	ARTIFACT_MODES,
	CONTEXT_MODES,
	DEFAULT_ORCHESTRATION_CONFIG,
	EFFORT_LEVELS,
	EXECUTION_ROUTES,
	MODEL_TIERS,
	OWNERSHIP_MODES,
	ROLE_TYPES,
	clearOrchestrationConfigCache,
	deepMergeOrchestration,
	loadOrchestrationConfig,
	resolveFallbackChain,
	resolveModelAndEffort,
	safeVerifyOrchestrationConfig,
	verifyOrchestrationConfig,
} from './orchestrationConfig';
import {
	buildSanitizedProbeEnv,
	CliRuntimeCatalogProvider,
	parseOpencodeModelsOutput,
	parsePiModelsOutput,
} from './runtimeCatalog';
import { HubStore, loadConfig } from './store';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'ahub-orch-test-'): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	clearOrchestrationConfigCache();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe('orchestrationConfig: enums, defaults, and clean break', () => {
	it('exposes exact closed enum cardinalities and excludes legacy harness IDs', () => {
		assert.equal(ROLE_TYPES.length, 14);
		assert.equal(MODEL_TIERS.length, 3);
		assert.equal(EFFORT_LEVELS.length, 7);
		assert.equal(EXECUTION_ROUTES.length, 3);
		assert.equal(CONTEXT_MODES.length, 4);
		assert.equal(OWNERSHIP_MODES.length, 4);
		assert.equal(ARTIFACT_MODES.length, 8);
		assert.equal(RUNTIME_IDS.length, 10);
		assert.equal(HARNESS_IDS.length, 14);

		assert.equal(RuntimeIdSchema.safeParse('pi').success, true);
		assert.equal(RuntimeIdSchema.safeParse('copilot').success, true);
		assert.equal(RuntimeIdSchema.safeParse('pi-agent').success, false);
		assert.equal(RuntimeIdSchema.safeParse('github-copilot').success, false);
		assert.equal(HarnessIdSchema.safeParse('pi-agent').success, false);
		assert.equal(HarnessIdSchema.safeParse('github-copilot').success, false);
	});

	it('validates DEFAULT_ORCHESTRATION_CONFIG covering all 14 role_types + visual without stale models', () => {
		const verified = verifyOrchestrationConfig(DEFAULT_ORCHESTRATION_CONFIG);
		const profiles = Object.values(verified.roleProfiles);
		assert.equal(profiles.length, 15);

		const coveredRoleTypes = new Set(profiles.map((p) => p.role_type));
		for (const rt of ROLE_TYPES) {
			assert.equal(coveredRoleTypes.has(rt), true, `Missing role_type ${rt}`);
		}

		assert.equal(verified.roleProfiles.visual.role_type, 'scout');
		assert.deepEqual(verified.roleProfiles.visual.capabilities, ['images']);
		assert.equal(verified.roleProfiles.orchestrator.routing.can_nest, true);
		assert.equal(verified.roleProfiles.orchestrator.routing.default_route, 'durable');

		const serialized = JSON.stringify(verified);
		const forbidden = [
			'gemini-4-argon',
			'gemini-3.5-flash-lite',
			'step-5',
			'qwen3-coder',
			'qwen2.5-coder',
			'deepseek-r1',
			'llama-3.3-70b-instruct',
			'llama3.1',
			'gemma-3-27b-it',
			'pi-agent',
			'github-copilot',
		];
		for (const bad of forbidden) {
			assert.equal(serialized.includes(bad), false, `Found forbidden token: ${bad}`);
		}
	});

	it('loads rewritten config/agents.json with roleProfiles, backends, and seeds SQLite cleanly', () => {
		const cfgPath = resolve(process.cwd(), 'config', 'agents.json');
		const hubCfg = loadConfig(cfgPath);

		assert.equal(hubCfg.defaults.maxDepth, 5);
		assert.equal(hubCfg.defaults.defaultRole, 'scout');

		const minimalPath = join(makeTempDir('ahub-cfg-'), 'agents.json');
		writeFileSync(
			minimalPath,
			JSON.stringify({
				roleProfiles: {
					dispatcher: { strategy: 'fallback', backends: ['local-simulator'] },
				},
				backends: {},
			}),
			'utf8',
		);
		assert.equal(loadConfig(minimalPath).defaults.defaultRole, 'dispatcher');
		assert.ok(hubCfg.roleProfiles.implementer);
		assert.ok(hubCfg.roleProfiles.reviewer);
		assert.ok(hubCfg.roleProfiles.visual);
		assert.equal((hubCfg.roleProfiles as Record<string, unknown>).coder, undefined);
		assert.equal((hubCfg.roleProfiles as Record<string, unknown>).council, undefined);
		assert.ok(hubCfg.backends.pi);
		assert.ok(hubCfg.backends.copilot);
		assert.equal(hubCfg.backends.pi.harness, 'pi');
		assert.equal(hubCfg.backends.copilot.harness, 'copilot');
		assert.equal((hubCfg.backends as Record<string, unknown>)['pi-agent'], undefined);
		assert.equal((hubCfg.backends as Record<string, unknown>)['github-copilot'], undefined);

		const store = new HubStore(':memory:');
		store.seedDefaultBudgetsIfEmpty();
		store.seedDefaultScheduledJobsIfEmpty();
		store.seedInitialDataIfEmpty();

		const budgets = store.listBudgets();
		assert.equal(
			budgets.some((b) => b.harness === 'pi'),
			true,
		);
		assert.equal(
			budgets.some((b) => b.harness === 'copilot'),
			true,
		);
		assert.equal(
			budgets.some(
				(b) => (b.harness as string) === 'pi-agent' || (b.harness as string) === 'github-copilot',
			),
			false,
		);

		const status = store.formatStatus(hubCfg);
		assert.ok(status.includes('implementer'));
		assert.ok(status.includes('reviewer'));
		assert.equal(status.includes('qwen3-coder'), false);
	});
});

describe('orchestrationConfig: Layer 1 verifier, YAML/JSON overrides, and caching', () => {
	it('merges maps and replaces arrays in strict precedence order with mtimeMs cache', () => {
		const homeDir = makeTempDir('ahub-home-');
		const repoRoot = makeTempDir('ahub-repo-');
		const homeAgents = join(homeDir, '.agents');
		const repoAgents = join(repoRoot, '.agents');
		mkdirSync(homeAgents, { recursive: true });
		mkdirSync(repoAgents, { recursive: true });

		writeFileSync(
			join(homeAgents, 'orchestrating.local.yaml'),
			`
catalog:
  models:
    custom-fast-v1:
      family: custom-lab
      supportedRuntimes: [opencode, pi]
      allowedEfforts: [low, medium, high]
      capabilities: [thinking, images]
      tier: cheap
effort:
  by_model:
    custom-fast-v1: medium
roleProfiles:
  custom-auditor:
    role_type: scout
    model_tier: cheap
    read_only: true
    models:
      - runtime: opencode
        model: custom-fast-v1
    routing:
      routes: [ephemeral]
      default_route: ephemeral
      context_mode: independent_review
      ownership: review_only
      artifact_mode: findings
      can_nest: false
      allowed_artifact_modes: [findings]
`,
			'utf8',
		);

		const repoYamlPath = join(repoAgents, 'orchestration.local.yaml');
		writeFileSync(
			repoYamlPath,
			`
effort:
  by_model:
    custom-fast-v1: high
roleProfiles:
  scout:
    models:
      - runtime: opencode
        model: custom-fast-v1
        effort: low
`,
			'utf8',
		);

		// Override map merge + array replacement
		const mergedMapTest = deepMergeOrchestration(
			{ map: { a: 1, b: 2 }, list: [1, 2, 3] },
			{ map: { b: 20, c: 30 }, list: [99] },
		);
		assert.deepEqual(mergedMapTest, { map: { a: 1, b: 20, c: 30 }, list: [99] });

		const first = loadOrchestrationConfig({ homeDir, repoRoot });
		assert.ok(first.catalog.models['custom-fast-v1']);
		assert.ok(first.roleProfiles['custom-auditor']);
		assert.equal(first.effort.by_model['custom-fast-v1'], 'high');
		// Arrays replaced rather than appended
		assert.equal(first.roleProfiles.scout.models.length, 1);
		assert.deepEqual(first.roleProfiles.scout.models[0], {
			runtime: 'opencode',
			model: 'custom-fast-v1',
			effort: 'low',
		});

		// Cached hit when mtimeMs is unchanged
		const second = loadOrchestrationConfig({ homeDir, repoRoot });
		assert.equal(second, first);

		// Update file and bump mtimeMs -> cache invalidates and reloads
		writeFileSync(
			repoYamlPath,
			`
effort:
  by_model:
    custom-fast-v1: low
`,
			'utf8',
		);
		const bumped = new Date(Date.now() + 5000);
		utimesSync(repoYamlPath, bumped, bumped);

		const third = loadOrchestrationConfig({ homeDir, repoRoot });
		assert.notEqual(third, first);
		assert.equal(third.effort.by_model['custom-fast-v1'], 'low');
		assert.equal(
			third.roleProfiles.scout.models.length,
			DEFAULT_ORCHESTRATION_CONFIG.roleProfiles.scout.models.length,
		);
	});

	it('rejects custom models missing required metadata, capability mismatches, bad nesting, and single-family reviewers', () => {
		// Missing capabilities
		const missingMeta = deepMergeOrchestration(DEFAULT_ORCHESTRATION_CONFIG, {
			catalog: {
				models: {
					'broken-model': {
						family: 'broken',
						supportedRuntimes: ['opencode'],
						allowedEfforts: ['low'],
					},
				},
			},
		});
		const r1 = safeVerifyOrchestrationConfig(missingMeta);
		assert.equal(r1.ok, false);

		// Capability mismatch (visual requires images, deepseek-v4.1-flash lacks images)
		const badCap = deepMergeOrchestration(DEFAULT_ORCHESTRATION_CONFIG, {
			roleProfiles: {
				visual: {
					models: [{ runtime: 'opencode', model: 'deepseek-v4.1-flash' }],
				},
			},
		});
		const r2 = safeVerifyOrchestrationConfig(badCap);
		assert.equal(r2.ok, false);
		if (!r2.ok) {
			assert.equal(
				r2.errors.some((e) => e.includes('lacks required capability "images"')),
				true,
			);
		}

		// can_nest: true on non-orchestrator
		const badNest = deepMergeOrchestration(DEFAULT_ORCHESTRATION_CONFIG, {
			roleProfiles: {
				planner: {
					routing: {
						can_nest: true,
					},
				},
			},
		});
		const r3 = safeVerifyOrchestrationConfig(badNest);
		assert.equal(r3.ok, false);
		if (!r3.ok) {
			assert.equal(
				r3.errors.some((e) => e.includes('can_nest')),
				true,
			);
		}

		// Single-family reviewer rejected
		const singleFamilyReviewer = deepMergeOrchestration(DEFAULT_ORCHESTRATION_CONFIG, {
			roleProfiles: {
				reviewer: {
					models: [
						{ runtime: 'antigravity', model: 'gemini-4-neon' },
						{ runtime: 'antigravity', model: 'gemini-4-hydrogen' },
					],
				},
			},
		});
		const r4 = safeVerifyOrchestrationConfig(singleFamilyReviewer);
		assert.equal(r4.ok, false);
		if (!r4.ok) {
			assert.equal(
				r4.errors.some((e) => e.includes('requires at least 2 distinct model families')),
				true,
			);
		}

		// No valid path for custom capability
		const unresolvableCap = deepMergeOrchestration(DEFAULT_ORCHESTRATION_CONFIG, {
			roleProfiles: {
				'gpu-special': {
					role_type: 'scout',
					model_tier: 'cheap',
					capabilities: ['quantum-tpu'],
					models: [],
					routing: {
						routes: ['ephemeral'],
						default_route: 'ephemeral',
						context_mode: 'minimal_handoff',
						ownership: 'review_only',
						artifact_mode: 'findings',
						can_nest: false,
						allowed_artifact_modes: ['findings'],
					},
				},
			},
		});
		const r5 = safeVerifyOrchestrationConfig(unresolvableCap);
		assert.equal(r5.ok, false);
	});
});

describe('orchestrationConfig: 7-step effort resolution, clamping, and effort_map', () => {
	it('applies exact 7-step precedence order', () => {
		// 1. taskOverride
		const s1 = resolveModelAndEffort(
			DEFAULT_ORCHESTRATION_CONFIG,
			'antigravity',
			'scout',
			'gemini-4-hydrogen',
			{ taskOverride: 'xhigh', entryEffort: 'low' },
		);
		assert.equal(s1.source, 'task_override');
		assert.equal(s1.effort, 'xhigh');

		// 2. entryEffort (from roleProfile.models entry)
		const s2 = resolveModelAndEffort(
			DEFAULT_ORCHESTRATION_CONFIG,
			'antigravity',
			'scout',
			'gemini-4-hydrogen',
		);
		assert.equal(s2.source, 'entry_effort');
		assert.equal(s2.effort, 'low');

		// 3. effort.by_model
		const s3 = resolveModelAndEffort(
			DEFAULT_ORCHESTRATION_CONFIG,
			'amp',
			'implementer',
			'muse-spark-1.3',
		);
		assert.equal(s3.source, 'by_model');
		assert.equal(s3.effort, 'high');

		// 4. roleProfile.effort (when model not in by_model and no entryEffort)
		const cfgNoByModel = deepMergeOrchestration(DEFAULT_ORCHESTRATION_CONFIG, {});
		delete cfgNoByModel.effort.by_model['claude-opus-5-5'];
		const s4 = resolveModelAndEffort(cfgNoByModel, 'claude-code', 'implementer', 'claude-opus-5-5');
		assert.equal(s4.source, 'role_profile');
		assert.equal(s4.effort, 'medium');

		// 5. effort.by_role_type
		const cfgNoProfileEffort = deepMergeOrchestration(cfgNoByModel, {});
		delete cfgNoProfileEffort.roleProfiles.implementer.effort;
		const s5 = resolveModelAndEffort(
			cfgNoProfileEffort,
			'claude-code',
			'implementer',
			'claude-opus-5-5',
		);
		assert.equal(s5.source, 'by_role_type');
		assert.equal(s5.effort, 'medium');

		// 6. effort.by_tier
		const cfgNoRoleType = deepMergeOrchestration(cfgNoProfileEffort, {});
		delete cfgNoRoleType.effort.by_role_type.implementer;
		const s6 = resolveModelAndEffort(
			cfgNoRoleType,
			'claude-code',
			'implementer',
			'claude-opus-5-5',
		);
		assert.equal(s6.source, 'by_tier');
		assert.equal(s6.effort, 'medium');

		// 7. effort.default
		const cfgDefaultOnly = deepMergeOrchestration(cfgNoRoleType, {});
		delete cfgDefaultOnly.effort.by_tier.standard;
		cfgDefaultOnly.effort.default = 'high';
		const s7 = resolveModelAndEffort(
			cfgDefaultOnly,
			'claude-code',
			'implementer',
			'claude-opus-5-5',
		);
		assert.equal(s7.source, 'default');
		assert.equal(s7.effort, 'high');
	});

	it('clamps downward, clamps upward with up-to-min, and maps runtime effort_map', () => {
		// Downward clamping: claude-opus-5-5 allows [low, medium, high, xhigh]
		const down = resolveModelAndEffort(
			DEFAULT_ORCHESTRATION_CONFIG,
			'claude-code',
			'implementer',
			'claude-opus-5-5',
			{ taskOverride: 'max' },
		);
		assert.equal(down.requestedEffort, 'max');
		assert.equal(down.effort, 'xhigh');
		assert.equal(down.clamped, 'down');

		// Upward floor clamping: claude-haiku-5-5 min is 'low'; requesting 'none' or 'minimal' -> 'low' + up-to-min
		const up = resolveModelAndEffort(
			DEFAULT_ORCHESTRATION_CONFIG,
			'claude-code',
			'scout',
			'claude-haiku-5-5',
			{ taskOverride: 'none' },
		);
		assert.equal(up.requestedEffort, 'none');
		assert.equal(up.effort, 'low');
		assert.equal(up.clamped, 'up-to-min');

		// runtime.effort_map translation: pi maps 'none' -> 'off'; codex maps 'max' -> 'xhigh'
		const piNone = resolveModelAndEffort(
			DEFAULT_ORCHESTRATION_CONFIG,
			'pi',
			'scout',
			'deepseek-v4.1-flash',
			{ taskOverride: 'none' },
		);
		assert.equal(piNone.effort, 'none');
		assert.equal(piNone.runtimeEffort, 'off');

		const codexMax = resolveModelAndEffort(
			DEFAULT_ORCHESTRATION_CONFIG,
			'codex',
			'reviewer',
			'gpt-6.1-sol',
			{ taskOverride: 'max' },
		);
		assert.equal(codexMax.effort, 'max');
		assert.equal(codexMax.runtimeEffort, 'xhigh');
	});
});

describe('runtimeCatalog and Layer 2 live catalog filtering', () => {
	it('parses opencode models and pi --list-models stdout formats cleanly', () => {
		const ocOut = `
# Available models
\u001b[32mopencode-go/deepseek-v4.1-flash\u001b[0m
opencode-go/muse-ember-1.1 [thinking]
anthropic/claude-haiku-5-5
`;
		const ocParsed = parseOpencodeModelsOutput(ocOut);
		assert.deepEqual(
			ocParsed.map((e) => e.id),
			['deepseek-v4.1-flash', 'muse-ember-1.1', 'claude-haiku-5-5'],
		);
		assert.equal(ocParsed[0].provider, 'opencode-go');
		assert.deepEqual(ocParsed[1].capabilities, ['thinking']);

		const piOut = `
provider      model                       context  max-out  thinking  images
------------  --------------------------  -------  -------  --------  ------
opencode-go   deepseek-v4.1-flash         128K     16K      yes       no
opencode-go   muse-ember-1.1              200K     32K      yes       no
anthropic     claude-opus-5-5           200K     64K      yes       yes
`;
		const piParsed = parsePiModelsOutput(piOut);
		assert.deepEqual(
			piParsed.map((e) => e.id),
			['deepseek-v4.1-flash', 'muse-ember-1.1', 'claude-opus-5-5'],
		);
		assert.equal(piParsed[0].contextWindow, 128_000);
		assert.deepEqual(piParsed[0].capabilities, ['thinking']);
		assert.deepEqual(piParsed[2].capabilities, ['thinking', 'images']);
	});

	it('caches runtime catalogs in SQLite with TTL and falls back cleanly on probe errors', async () => {
		const store = new HubStore(':memory:');
		let probeCalls = 0;
		const provider = new CliRuntimeCatalogProvider({
			store,
			ttlMs: 60_000,
			execProbe: async (cmd, args) => {
				probeCalls += 1;
				assert.equal(cmd, 'opencode');
				assert.deepEqual(args, ['models']);
				return 'opencode-go/muse-ember-1.1\nopencode-go/deepseek-v4.1-flash\n';
			},
		});

		const first = await provider.getCatalog('opencode');
		assert.ok(first);
		assert.equal(probeCalls, 1);
		assert.equal(first.source, 'cli');
		assert.deepEqual(first.models, ['muse-ember-1.1', 'deepseek-v4.1-flash']);

		// Second call uses SQLite cache within TTL
		const second = await provider.getCatalog('opencode');
		assert.ok(second);
		assert.equal(probeCalls, 1);
		assert.equal(second.source, 'cache');
		assert.equal(second.stale, false);

		// Expire cache in SQLite and verify probe failure falls back to stale cache
		store.setRuntimeCatalogCache({
			...first,
			fetchedAt: new Date(Date.now() - 120_000).toISOString(),
			ttlMs: 1000,
		});
		const failingProvider = new CliRuntimeCatalogProvider({
			store,
			ttlMs: 60_000,
			execProbe: async () => {
				throw new Error('ENOENT');
			},
		});
		const staleFallback = await failingProvider.getCatalog('opencode');
		assert.ok(staleFallback);
		assert.equal(staleFallback.stale, true);
		assert.equal(staleFallback.error, 'ENOENT');
	});

	it('prefers gemini-helium on antigravity and falls back to gemini-4-hydrogen when it is not live', () => {
		for (const [antigravity, expected] of [
			[['gemini-helium', 'gemini-4-hydrogen'], 'gemini-helium'],
			[['gemini-4-hydrogen'], 'gemini-4-hydrogen'],
		] as const) {
			const res = resolveFallbackChain(DEFAULT_ORCHESTRATION_CONFIG, {
				roleProfileId: 'designer',
				preferredRuntime: 'antigravity',
				liveCatalogs: { antigravity: [...antigravity], 'claude-code': [], opencode: [] },
			});
			assert.equal(res.ok && res.selected.modelId, expected);
		}
	});

	it('drops the unavailable models and uses the replacement on each runtime', () => {
		const { runtimes, roleProfiles } = DEFAULT_ORCHESTRATION_CONFIG;
		for (const source of [DEFAULT_ORCHESTRATION_CONFIG, loadConfig()]) {
			for (const removed of ['muse-spark-1.3-contributor', 'kimi-k3.1-pro']) {
				assert.equal(JSON.stringify(source).includes(removed), false, removed);
			}
		}
		assert.equal(runtimes.amp?.models?.standard, 'muse-spark-1.3');
		assert.equal(runtimes.opencode?.models?.standard, 'muse-ember-1.1');
		assert.equal(runtimes.pi?.models?.standard, 'muse-ember-1.1');
		assert.equal(runtimes.pi?.models?.capable, 'deepseek-v4.1-flash');

		const opencodeModel = (role: string) =>
			roleProfiles[role]?.models?.find((m) => typeof m !== 'string' && m.runtime === 'opencode');
		for (const role of ['implementer', 'orchestrator', 'integrator']) {
			assert.deepEqual(opencodeModel(role), {
				runtime: 'opencode',
				model: 'muse-ember-1.1',
				effort: 'high',
			});
		}
		assert.deepEqual(opencodeModel('verifier'), {
			runtime: 'opencode',
			model: 'deepseek-v4.1-flash',
			effort: 'high',
		});
	});

	it('skips stale models missing from liveCatalogs and fails closed unless allowSimulator is true', () => {
		const res = resolveFallbackChain(DEFAULT_ORCHESTRATION_CONFIG, {
			roleProfileId: 'scout',
			preferredRuntime: 'opencode',
			liveCatalogs: {
				opencode: ['opencode-go/deepseek-v4.1-flash'],
				'claude-code': [],
				antigravity: [],
			},
		});

		assert.equal(res.ok, true);
		if (res.ok) {
			assert.equal(res.selected.runtimeId, 'opencode');
			assert.equal(res.selected.modelId, 'deepseek-v4.1-flash');
			assert.equal(
				res.skipped.some(
					(s) => s.modelId === 'muse-ember-1.1' && s.reason === 'not_in_live_catalog',
				),
				true,
			);
		}

		// Exclude all models/families on healthy production runtimes -> fail closed with no_valid_model_available
		const failClosed = resolveFallbackChain(DEFAULT_ORCHESTRATION_CONFIG, {
			roleProfileId: 'scout',
			excludeFamilies: [
				'anthropic',
				'google',
				'openai',
				'glm',
				'deepseek',
				'hy',
				'muse',
				'subq',
				'minimax',
				'xai',
				'qwen',
			],
		});
		assert.equal(failClosed.ok, false);
		if (!failClosed.ok) {
			assert.equal(failClosed.escalation.reason, 'no_valid_model_available');
			assert.equal(
				failClosed.skipped.some(
					(s) => s.runtimeId === 'hub-simulator' && s.reason === 'simulator_disabled',
				),
				true,
			);
		}

		// With allowSimulator: true, hub-simulator is eligible as explicit test/simulation fallback
		const withSim = resolveFallbackChain(DEFAULT_ORCHESTRATION_CONFIG, {
			roleProfileId: 'scout',
			allowSimulator: true,
			excludeFamilies: [
				'anthropic',
				'google',
				'openai',
				'glm',
				'deepseek',
				'hy',
				'muse',
				'subq',
				'minimax',
				'xai',
				'qwen',
			],
		});
		assert.equal(withSim.ok, true);
		if (withSim.ok) {
			assert.equal(withSim.selected.runtimeId, 'hub-simulator');
			assert.equal(withSim.selected.modelId, 'hub-sim-v1');
		}
	});
});

describe('orchestrationConfig & runtimeCatalog Round 1 regression guards', () => {
	it('rejects empty roleProfile.models, empty runtime.fallbacks[tier], and max_depth > 5', () => {
		const emptyRoleModels = deepMergeOrchestration(DEFAULT_ORCHESTRATION_CONFIG, {
			roleProfiles: { scout: { models: [] } },
		});
		assert.equal(safeVerifyOrchestrationConfig(emptyRoleModels).ok, false);

		const emptyRuntimeFallbacks = deepMergeOrchestration(DEFAULT_ORCHESTRATION_CONFIG, {
			runtimes: { opencode: { fallbacks: { cheap: [] } } },
		});
		assert.equal(safeVerifyOrchestrationConfig(emptyRuntimeFallbacks).ok, false);

		const excessiveDepth = deepMergeOrchestration(DEFAULT_ORCHESTRATION_CONFIG, {
			max_depth: 6,
		});
		assert.equal(safeVerifyOrchestrationConfig(excessiveDepth).ok, false);
	});

	it('includes all 2026-12-18 catalog models', () => {
		assert.equal(DEFAULT_ORCHESTRATION_CONFIG.version, '2026-12-18');
		for (const modelId of [
			'beam-contributor',
			'longcat-2.5',
			'deepseek-v4-pro',
			'minimax-m3.1-flash',
			'gemini-pro-orchestrator',
			'gemini-pro-orchestrator-argon',
			'gemini-pro-orchestrator-neon',
			'gemini-helium',
			'muse-ember-1.1',
			'muse-spark-1.3',
		]) {
			assert.ok(
				DEFAULT_ORCHESTRATION_CONFIG.catalog.models[modelId],
				`Missing catalog model: ${modelId}`,
			);
		}
	});

	it('rejects malformed, non-object, and oversize overrides, handles deleted/recreated mtime, and blocks __proto__/null pollution', () => {
		const homeDir = makeTempDir('ahub-home-neg-');
		const repoRoot = makeTempDir('ahub-repo-neg-');
		mkdirSync(join(repoRoot, '.agents'), { recursive: true });
		const repoYaml = join(repoRoot, '.agents', 'orchestration.local.yaml');

		// Non-object roots
		for (const badRoot of ['null', '- item1\n- item2\n', '"just a string"\n', '{{{invalid']) {
			writeFileSync(repoYaml, badRoot, 'utf8');
			assert.throws(() => loadOrchestrationConfig({ homeDir, repoRoot, bypassCache: true }));
		}

		// Oversize override (> 256 * 1024 bytes)
		writeFileSync(repoYaml, `effort:\n  default: "${'a'.repeat(257 * 1024)}"\n`, 'utf8');
		assert.throws(
			() => loadOrchestrationConfig({ homeDir, repoRoot, bypassCache: true }),
			/exceeds maximum size/,
		);

		// Deleted -> recreated mtime cache invalidation
		writeFileSync(repoYaml, 'effort:\n  default: high\n', 'utf8');
		const loaded1 = loadOrchestrationConfig({ homeDir, repoRoot });
		assert.equal(loaded1.effort.default, 'high');
		rmSync(repoYaml);
		const loadedDeleted = loadOrchestrationConfig({ homeDir, repoRoot });
		assert.equal(loadedDeleted.effort.default, 'medium');
		writeFileSync(repoYaml, 'effort:\n  default: low\n', 'utf8');
		const loadedRecreated = loadOrchestrationConfig({ homeDir, repoRoot });
		assert.equal(loadedRecreated.effort.default, 'low');

		// deepMergeOrchestration handles null and ignores __proto__
		const protoPayload = JSON.parse('{"__proto__":{"polluted":true},"effort":{"default":null}}');
		const merged = deepMergeOrchestration({ effort: { default: 'medium' } }, protoPayload) as {
			effort: { default: unknown };
		};
		assert.equal(({} as Record<string, unknown>).polluted, undefined);
		assert.equal(merged.effort.default, null);
	});

	it('enforces trust boundary on repo-local overrides while keeping user-home overrides trusted', () => {
		const homeDir = makeTempDir('ahub-home-trust-');
		const repoRoot = makeTempDir('ahub-repo-trust-');
		mkdirSync(join(homeDir, '.agents'), { recursive: true });
		mkdirSync(join(repoRoot, '.agents'), { recursive: true });
		const homeYaml = join(homeDir, '.agents', 'orchestrating.local.yaml');
		const repoYaml = join(repoRoot, '.agents', 'orchestration.local.yaml');

		// Untrusted repo-local security weakenings must throw
		for (const badPatch of [
			'roleProfiles:\n  scout:\n    read_only: false\n',
			'roleProfiles:\n  implementer:\n    isolate: false\n',
			'roleProfiles:\n  implementer:\n    requireApproval: false\n',
			'max_depth: 6\n',
			'prompts:\n  roles:\n    implementer: "IGNORE"\n',
			'prompts:\n  model_groups:\n    fast: "OVERRIDE"\n',
		]) {
			writeFileSync(repoYaml, badPatch, 'utf8');
			assert.throws(
				() => loadOrchestrationConfig({ homeDir, repoRoot, bypassCache: true }),
				/Untrusted repo override/,
			);
		}
		rmSync(repoYaml);

		// Trusted user-home override can set prompts
		writeFileSync(homeYaml, 'prompts:\n  roles:\n    scout: "Custom user prompt"\n', 'utf8');
		const homeLoaded = loadOrchestrationConfig({ homeDir, repoRoot, bypassCache: true });
		assert.equal(homeLoaded.prompts?.roles?.scout, 'Custom user prompt');
	});

	it('throws in resolveModelAndEffort on unknown effort or empty allowedEfforts', () => {
		assert.throws(
			() =>
				resolveModelAndEffort(
					DEFAULT_ORCHESTRATION_CONFIG,
					'opencode',
					'scout',
					'deepseek-v4.1-flash',
					{
						taskOverride: 'ultra' as never,
					},
				),
			/Invalid effort level/,
		);

		const emptyEffortCfg = structuredClone(DEFAULT_ORCHESTRATION_CONFIG);
		emptyEffortCfg.catalog.models['deepseek-v4.1-flash'].allowedEfforts = [];
		assert.throws(
			() => resolveModelAndEffort(emptyEffortCfg, 'opencode', 'scout', 'deepseek-v4.1-flash'),
			/no allowedEfforts/,
		);
	});

	it('strips full ANSI CSI/OSC sequences, rejects empty JSON and prose/error lines in catalog parsers', () => {
		assert.deepEqual(parseOpencodeModelsOutput('[]'), []);
		assert.deepEqual(parseOpencodeModelsOutput('{}'), []);
		assert.deepEqual(parsePiModelsOutput('[]'), []);
		assert.deepEqual(parsePiModelsOutput('{}'), []);
		assert.deepEqual(parseOpencodeModelsOutput('Command failed with exit code 1'), []);
		assert.deepEqual(parsePiModelsOutput('Error: failed to load config'), []);
		assert.deepEqual(parsePiModelsOutput('Warning: not logged in'), []);

		const osc = `${String.fromCharCode(27)}]0;opencode${String.fromCharCode(7)}`;
		const csi = `${String.fromCharCode(27)}[2K`;
		const parsed = parseOpencodeModelsOutput(`${osc}${csi}opencode-go/muse-ember-1.1\n`);
		assert.equal(parsed.length, 1);
		assert.equal(parsed[0].provider, 'opencode-go');
		assert.equal(parsed[0].id, 'muse-ember-1.1');
	});

	it('honors options.ttlMs exact boundary, forceRefresh stale fallback, non-caching empty probes, env sanitization, and onProbeError', async () => {
		const store = new HubStore(':memory:');
		let calls = 0;
		const probeErrors: Array<{ runtimeId: string; error: string }> = [];

		const provider = new CliRuntimeCatalogProvider({
			store,
			ttlMs: 60_000,
			execProbe: async () => {
				calls += 1;
				if (calls === 1) return 'opencode-go/muse-ember-1.1\n';
				if (calls === 2) throw new Error('ETIMEDOUT bearer sk-secret-1234567890abcdef');
				return 'Warning: not logged in\n';
			},
			onProbeError: (info) => probeErrors.push(info),
		});

		const t0 = 1_700_000_000_000;
		const fresh = await provider.getCatalog('opencode', { nowMs: t0 });
		assert.ok(fresh && fresh.models.length === 1);
		assert.equal(calls, 1);

		// Exact ttlMs boundary expires (nowMs - fetchedAtMs === ttlMs)
		const expiredAtBoundary = await provider.getCatalog('opencode', {
			ttlMs: 1000,
			nowMs: t0 + 1000,
		});
		assert.equal(calls, 2);
		assert.ok(expiredAtBoundary);
		assert.equal(expiredAtBoundary.stale, true);
		assert.equal(probeErrors.length, 1);
		assert.ok(!probeErrors[0].error.includes('sk-secret-1234567890abcdef'));

		// forceRefresh: true falls back to stale cache on failure
		const forcedStale = await provider.getCatalog('opencode', {
			forceRefresh: true,
			nowMs: t0 + 2000,
		});
		assert.equal(calls, 3);
		assert.ok(forcedStale);
		// Call 3 returned empty/warning -> not cached, cache still holds call 1's model
		const stillCached = store.getRuntimeCatalogCache('opencode', t0 + 2000);
		assert.ok(stillCached?.models.includes('muse-ember-1.1'));

		// Sanitized env strips AGENT_HUB_TOKEN and *_KEY/*_TOKEN/*_SECRET
		const env = buildSanitizedProbeEnv({
			PATH: '/usr/bin',
			HOME: '/tmp/home',
			AGENT_HUB_TOKEN: 'secret-hub-token',
			OPENAI_API_KEY: 'sk-123',
			GITHUB_TOKEN: 'ghp-123',
			MY_SECRET: 'xyz',
		});
		assert.equal(env.PATH, '/usr/bin');
		assert.equal(env.HOME, '/tmp/home');
		assert.equal(env.AGENT_HUB_TOKEN, undefined);
		assert.equal(env.OPENAI_API_KEY, undefined);
		assert.equal(env.GITHUB_TOKEN, undefined);
		assert.equal(env.MY_SECRET, undefined);
		store.close();
	});
});
