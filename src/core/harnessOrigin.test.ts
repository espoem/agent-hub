import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { HARNESS_IDS, RUNTIME_IDS } from './errors';
import {
	DispatchInvariantError,
	isSimulatorExplicitlyEnabled,
	resolveBackendRuntime,
	resolveDirectBackendCandidate,
	resolveDispatchPlan,
} from './dispatchPlanner';
import type { ExecutorBackendConfig, HubConfig } from './types';

const shipped = JSON.parse(readFileSync(join(process.cwd(), 'config/agents.json'), 'utf8')) as {
	backends: Record<string, ExecutorBackendConfig>;
};

function backend(
	overrides: Pick<ExecutorBackendConfig, 'type' | 'harness'> & Partial<ExecutorBackendConfig>,
): ExecutorBackendConfig {
	return { layer: 'test', description: 'test backend', ...overrides };
}

function testCfg(backends: HubConfig['backends']): HubConfig {
	return {
		defaults: {
			timeoutMs: 10_000,
			failureThreshold: 2,
			baseCooldownMs: 30_000,
			maxCooldownMs: 120_000,
			maxDepth: 2,
			defaultRole: 'scout',
			maxHistoryMessages: 20,
			sandbox: 'none',
			preHandoffThreshold: 0.85,
			autoHandoffOnFallback: true,
			dlpEnabled: true,
			scoutCacheTtlSec: 300,
		},
		backends,
		roleProfiles: {
			scout: {
				strategy: 'fallback',
				roleType: 'scout',
				modelTier: 'cheap',
				effort: 'low',
				readOnly: true,
				backends: Object.keys(backends),
			},
		},
	};
}

function isDispatchError(code: string) {
	return (err: unknown) => err instanceof DispatchInvariantError && err.code === code;
}

describe('harness origin clarity', () => {
	it('shipped backends use canonical runtimes and hub-simulator means a simulator backend', () => {
		for (const [id, cfg] of Object.entries(shipped.backends)) {
			assert.ok(
				(HARNESS_IDS as readonly string[]).includes(cfg.harness),
				`${id} declares non-canonical harness ${cfg.harness}`,
			);
			assert.ok(
				(RUNTIME_IDS as readonly string[]).includes(cfg.harness),
				`${id} declares non-runtime harness ${cfg.harness}`,
			);
			if (cfg.harness === 'hub-simulator') {
				assert.equal(
					cfg.type,
					'simulator',
					`${id} is labeled hub-simulator without being a simulator`,
				);
			}
			if (cfg.type === 'simulator') {
				assert.equal(cfg.harness, 'hub-simulator', `${id} simulator must be labeled hub-simulator`);
			}
		}
	});

	it('fails loudly instead of relabeling a non-runtime harness as hub-simulator', () => {
		assert.equal(resolveBackendRuntime({ harness: 'hub-simulator' }), 'hub-simulator');
		assert.throws(
			() => resolveBackendRuntime({ harness: 'mcp' }),
			isDispatchError('invalid_backend_harness'),
		);
	});

	it('resolveDirectBackendCandidate keeps the backend harness and never synthesizes hub-simulator', () => {
		const cfg = testCfg({
			'local-simulator': backend({
				type: 'simulator',
				harness: 'hub-simulator',
				models: ['hub-sim-v1'],
			}),
			'mcp-bridge': backend({
				type: 'cli',
				place: { read: 'host', write: 'host' },
				harness: 'mcp',
			}),
		});

		const sim = resolveDirectBackendCandidate(cfg, 'local-simulator', 'scout');
		assert.ok(sim);
		assert.equal(sim.harness, 'hub-simulator');
		assert.equal(sim.runtime, 'hub-simulator');

		assert.throws(
			() => resolveDirectBackendCandidate(cfg, 'mcp-bridge', 'scout'),
			isDispatchError('invalid_backend_harness'),
		);
	});

	it('simulator candidates require explicit enablement and keep the simulator harness', () => {
		const backends = {
			'local-simulator': backend({
				type: 'simulator',
				harness: 'hub-simulator',
				models: ['hub-sim-v1'],
			}),
			'opencode-go': backend({
				type: 'cli',
				place: { read: 'host', write: 'host' },
				harness: 'opencode',
				models: ['muse-ember-1.1'],
			}),
		} satisfies HubConfig['backends'];
		const declared = testCfg(backends);
		const scoped = testCfg(backends);
		scoped.roleProfiles.scout!.backends = ['opencode-go'];

		const prevAllow = process.env.AGENT_HUB_ALLOW_SIMULATOR;
		delete process.env.AGENT_HUB_ALLOW_SIMULATOR;
		try {
			assert.equal(isSimulatorExplicitlyEnabled(declared, declared.roleProfiles.scout, {}), true);
			assert.equal(isSimulatorExplicitlyEnabled(scoped, scoped.roleProfiles.scout, {}), false);
			assert.equal(
				isSimulatorExplicitlyEnabled(scoped, scoped.roleProfiles.scout, { allowSimulator: true }),
				true,
			);
			assert.equal(
				isSimulatorExplicitlyEnabled(scoped, scoped.roleProfiles.scout, {
					agent: 'local-simulator',
				}),
				true,
			);

			const declaredPlan = resolveDispatchPlan({
				cfgDoc: declared,
				roleProfileId: 'scout',
				req: {},
			});
			assert.equal(declaredPlan.ok, true);
			if (declaredPlan.ok) {
				const simCand = declaredPlan.candidates.find((c) => c.backendId === 'local-simulator');
				assert.ok(simCand);
				assert.equal(simCand.runtime, 'hub-simulator');
				assert.equal(simCand.harness, 'hub-simulator');
			}

			const scopedPlan = resolveDispatchPlan({
				cfgDoc: scoped,
				roleProfileId: 'scout',
				req: { allowSimulator: true },
			});
			assert.equal(scopedPlan.ok, true);
			if (scopedPlan.ok) {
				assert.equal(
					scopedPlan.candidates.some((c) => c.backendId === 'local-simulator'),
					false,
				);
			}
		} finally {
			if (prevAllow !== undefined) process.env.AGENT_HUB_ALLOW_SIMULATOR = prevAllow;
		}
	});
});
