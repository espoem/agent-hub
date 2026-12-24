import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { executeDagPlan } from './dag';
import { validateDispatchInvariants } from './dispatchPlanner';
import { HubStore, loadConfig } from './store';
import type { ExecutionRequest } from './types';

describe('DAG route invariants', () => {
	const cfg = loadConfig();

	it('selects a permitted route for every configured roleProfile in executeDagPlan', async () => {
		const store = new HubStore(':memory:');
		try {
			for (const [roleName, roleCfg] of Object.entries(cfg.roleProfiles)) {
				const allowedRoutes = roleCfg.routing?.routes ?? [];
				const seenRoutes: Array<ExecutionRequest['route']> = [];
				const result = await executeDagPlan(
					store,
					cfg,
					{
						objective: `Verify role ${roleName}`,
						nodes: [
							{
								id: `node-${roleName}`,
								title: `Role ${roleName} check`,
								role: roleName,
								prompt: `Verify DAG route for ${roleName}`,
								dependsOn: [],
							},
						],
					},
					async (req) => {
						seenRoutes.push(req.route);
						validateDispatchInvariants({
							req: {
								route: req.route,
								requireApproval: req.requireApproval,
								readOnly: req.readOnly,
							},
							roleCfg,
							roleName,
						});
						return {
							ok: true,
							taskId: `t-${roleName}`,
							text: 'ok',
							handledBy: 'test-harness',
							handledHarness: 'ui',
							durationMs: 1,
						};
					},
				);

				assert.equal(
					result.status,
					'completed',
					`DAG node for role "${roleName}" failed: ${result.nodeResults[0]?.error ?? ''}`,
				);
				assert.equal(seenRoutes.length, 1);
				if (allowedRoutes.length > 0) {
					assert.ok(
						allowedRoutes.includes(seenRoutes[0]!),
						`Role "${roleName}" received disallowed route "${String(seenRoutes[0])}" (allowed: ${allowedRoutes.join(', ')})`,
					);
				}
			}
		} finally {
			store.close();
		}
	});

	it('skips later DAG waves when previous waves produced no completed outputs', async () => {
		const store = new HubStore(':memory:');
		try {
			let calls = 0;
			const result = await executeDagPlan(
				store,
				cfg,
				{
					objective: 'Skip downstream wave when upstream fails',
					abortOnFailure: false,
					nodes: [
						{
							id: 'upstream',
							title: 'Upstream',
							role: 'scout',
							prompt: 'fail please',
							dependsOn: [],
						},
						{
							id: 'downstream',
							title: 'Downstream council',
							role: 'juror',
							prompt: 'review nothing',
							dependsOn: ['upstream'],
						},
					],
				},
				async () => {
					calls += 1;
					return {
						ok: false,
						skipped: true,
						taskId: 't-fail',
						text: 'boom',
						durationMs: 1,
					};
				},
			);
			assert.equal(calls, 1, 'downstream node must not execute over empty upstream output');
			assert.equal(result.nodeResults[0]?.status, 'failed');
			assert.equal(result.nodeResults[1]?.status, 'skipped');
			assert.equal(result.status, 'failed');
		} finally {
			store.close();
		}
	});
});
