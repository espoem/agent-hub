import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { executeDagPlan } from './dag';
import { validateDispatchInvariants } from './dispatchPlanner';
import {
	buildSeatbeltProfile,
	buildSrtSettings,
	DEFAULT_SANDBOX_CONFIG,
	previewSandboxInvocation,
	probeSandboxBackends,
	wrapWithSandbox,
} from './sandbox';
import { HubStore, loadConfig } from './store';
import type { ExecutionRequest, SandboxNetworkPolicy } from './types';

function expandHome(p: string): string {
	if (p === '~') return homedir();
	if (p.startsWith('~/')) return join(homedir(), p.slice(2));
	return p;
}

describe('Sandbox srt/seatbelt & DAG route invariants (dag-6b3a986a regression proof)', () => {
	const cfg = loadConfig();

	it('covers required CLI harness write dirs in both srt and seatbelt while preserving secret denies', () => {
		const expectedWrites: Record<string, string[]> = {
			'claude-sub': ['~/.claude'],
			antigravity: ['~/.gemini'],
			'opencode-go': ['~/.config/opencode', '~/.local/share/opencode', '~/.local/state/opencode'],
			pi: ['~/.pi'],
			copilot: ['~/Library/Caches/copilot'],
			'opencode-openrouter-free': [
				'~/.config/opencode',
				'~/.local/share/opencode',
				'~/.local/state/opencode',
			],
		};

		for (const [backendId, requiredDirs] of Object.entries(expectedWrites)) {
			const backend = cfg.backends[backendId];
			assert.ok(backend, `Missing backend ${backendId} in config/agents.json`);
			const declared = backend.allowWriteDirs ?? [];
			assert.ok(
				declared.length > 0,
				`Backend "${backendId}" must declare allowWriteDirs in config/agents.json`,
			);

			const srt = buildSrtSettings(
				'/tmp/demo-ws',
				declared,
				{ mode: 'localhost-only' },
				DEFAULT_SANDBOX_CONFIG.srt,
			);
			const seatbelt = buildSeatbeltProfile('/tmp/demo-ws', declared, { mode: 'localhost-only' });

			for (const reqDir of requiredDirs) {
				const expanded = expandHome(reqDir);
				assert.ok(
					srt.filesystem.allowWrite.includes(expanded),
					`srt allowWrite for "${backendId}" must include expanded "${expanded}"`,
				);
				assert.ok(
					seatbelt.includes(expanded),
					`seatbelt profile for "${backendId}" must include "${expanded}"`,
				);
			}

			assert.ok(srt.filesystem.denyRead.includes('~/.ssh'));
			assert.ok(srt.filesystem.denyWrite.includes('.env'));
			assert.ok(srt.filesystem.denyWrite.includes('.git/hooks'));
		}
	});

	it('enables network.allowLocalBinding for localhost-only and warm daemons under srt', () => {
		const localOnly = buildSrtSettings(
			'/tmp/demo-ws',
			[],
			{ mode: 'localhost-only' },
			DEFAULT_SANDBOX_CONFIG.srt,
		);
		assert.equal(localOnly.network.allowLocalBinding, true);

		const denyAll = buildSrtSettings(
			'/tmp/demo-ws',
			[],
			{ mode: 'deny-all' },
			DEFAULT_SANDBOX_CONFIG.srt,
		);
		assert.equal(denyAll.network.allowLocalBinding, false);
		assert.deepEqual(denyAll.network.allowedDomains, []);

		const opencode = cfg.backends['opencode-go'];
		assert.ok(opencode?.warm, 'opencode-go must have warm daemon config');
		const wrapped = wrapWithSandbox('opencode', ['run', 'ping'], {
			workDir: '/tmp/demo-ws',
			sandbox: 'srt',
			allowWriteDirs: opencode.allowWriteDirs ?? [],
			allowLocalBinding: Boolean(opencode.warm || opencode.allowLocalBinding),
			extraAllowedDomains: opencode.allowedDomains ?? [],
			networkPolicy: { mode: 'deny-all' },
			sandboxConfig: {
				...DEFAULT_SANDBOX_CONFIG,
				srt: { ...DEFAULT_SANDBOX_CONFIG.srt, binaryPath: process.execPath },
			},
			persistSrtSettings: false,
		});
		assert.equal(wrapped.sandboxUsed, 'srt');
	});

	it('allows declared cloud CLI inference domains under deny-all/localhost-only without opening arbitrary hosts', () => {
		const cloudBackends: Record<string, string> = {
			'claude-sub': 'api.anthropic.com',
			antigravity: '*.googleapis.com',
			pi: 'opencode.ai',
			copilot: 'api.githubcopilot.com',
			'opencode-openrouter-free': 'openrouter.ai',
		};

		for (const [backendId, requiredDomain] of Object.entries(cloudBackends)) {
			const backend = cfg.backends[backendId];
			assert.ok(backend, `Missing backend ${backendId}`);
			const declaredDomains = backend.allowedDomains ?? [];
			assert.ok(
				declaredDomains.includes(requiredDomain),
				`Backend "${backendId}" must declare "${requiredDomain}" in allowedDomains`,
			);
			assert.ok(
				!declaredDomains.includes('*'),
				`Backend "${backendId}" must never declare bare wildcard "*"`,
			);

			const srtDeny = buildSrtSettings(
				'/tmp/demo-ws',
				backend.allowWriteDirs ?? [],
				{ mode: 'deny-all' },
				{ ...DEFAULT_SANDBOX_CONFIG.srt, deniedDomains: ['blocked.example.com'] },
				{ extraAllowedDomains: declaredDomains },
			);
			assert.ok(
				srtDeny.network.allowedDomains.includes(requiredDomain),
				`srt deny-all with backend "${backendId}" must allow "${requiredDomain}"`,
			);
			assert.equal(
				new Set(srtDeny.network.allowedDomains).has('example.com'),
				false,
				'undeclared arbitrary host must remain blocked',
			);
		}
	});

	it('seatbelt profile allows PTY devices and backend inference egress under localhost-only/deny-all', () => {
		// Regression (2026-12-15): agy terminal tool failed with
		// "failed to create PTY: operation not permitted" inside both srt and
		// the hub seatbelt profile, which denied writes outside its allowlist
		// (no /dev/ptmx). Localhost-only seatbelt rules also denied the
		// harness inference endpoints agy validates models against.
		const localhostOnly = buildSeatbeltProfile(
			'/tmp/demo-ws',
			['~/.gemini'],
			{ mode: 'localhost-only' },
			{ extraAllowedDomains: ['*.googleapis.com'] },
		);
		assert.match(localhostOnly, /\/dev\/ptmx/);
		assert.match(localhostOnly, /\/dev\/ttys\[0-9\]\+/);
		assert.match(localhostOnly, /allowlist-policy: \*\.googleapis\.com/);
		// DNS resolves via the local mDNSResponder unix socket; denying it
		// makes agy model validation fail before any output is produced.
		assert.match(localhostOnly, /local unix-socket/);

		const denyAll = buildSeatbeltProfile(
			'/tmp/demo-ws',
			[],
			{ mode: 'deny-all' },
			{ extraAllowedDomains: ['*.googleapis.com'] },
		);
		assert.match(denyAll, /allowlist-policy: \*\.googleapis\.com/);

		const strictDenyAll = buildSeatbeltProfile(
			'/tmp/demo-ws',
			[],
			{ mode: 'deny-all', allowInferenceEgress: false },
			{ extraAllowedDomains: ['*.googleapis.com'] },
		);
		assert.doesNotMatch(strictDenyAll, /allowlist-policy:/);
	});

	it('honors the antigravity sandboxPreference under auto when the preferred backend is available', () => {
		const antigravity = cfg.backends.antigravity;
		assert.equal(antigravity?.sandboxPreference, 'seatbelt');
		const seatbeltProbe = probeSandboxBackends().find((p) => p.id === 'seatbelt');
		const wrapped = wrapWithSandbox('agy', ['-p', 'ping'], {
			workDir: '/tmp/demo-ws',
			sandbox: 'auto',
			preferredBackend: antigravity.sandboxPreference,
			persistSrtSettings: false,
		});
		try {
			if (seatbeltProbe?.enabled && seatbeltProbe.available && seatbeltProbe.supportedOnPlatform) {
				assert.equal(wrapped.sandboxUsed, 'seatbelt');
			} else {
				assert.notEqual(wrapped.sandboxUsed, 'seatbelt');
			}
		} finally {
			wrapped.cleanup?.();
		}
	});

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
								isolate: false,
							},
						],
					},
					async (req) => {
						seenRoutes.push(req.route);
						validateDispatchInvariants({
							req: {
								route: req.route,
								isolate: req.isolate,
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

	it('seatbelt profiles stay valid SBPL for loopback policies and previews match live per-backend declarations', () => {
		const policies: SandboxNetworkPolicy[] = [
			{ mode: 'localhost-only' },
			{ mode: 'allowlist', allowedHosts: ['127.0.0.1', 'example.com'] },
		];
		for (const policy of policies) {
			const profile = buildSeatbeltProfile('/tmp/demo-ws', [], policy);
			assert.ok(
				!profile.includes('127.0.0.1:*'),
				'SBPL network addresses accept only "*" or "localhost" — a literal 127.0.0.1:* invalidates the profile',
			);
			assert.ok(profile.includes('localhost:*'));
		}

		// ~/.cache is writable under srt by default (parity with the seatbelt profile).
		const srtDefault = buildSrtSettings(
			'/tmp/demo-ws',
			[],
			{ mode: 'deny-all' },
			DEFAULT_SANDBOX_CONFIG.srt,
		);
		assert.ok(srtDefault.filesystem.allowWrite.includes(join(homedir(), '.cache')));

		// Preview forwards per-backend declarations instead of an empty policy.
		const preview = previewSandboxInvocation({
			mode: 'srt',
			workDir: '/tmp/demo-ws',
			allowWriteDirs: ['~/.gemini'],
			extraAllowedDomains: ['*.googleapis.com'],
			allowLocalBinding: true,
		});
		const settings = JSON.parse(preview.configArtifactContent) as {
			filesystem: { allowWrite: string[] };
			network: { allowedDomains: string[]; allowLocalBinding: boolean };
		};
		assert.ok(settings.filesystem.allowWrite.includes(join(homedir(), '.gemini')));
		assert.ok(settings.network.allowedDomains.includes('*.googleapis.com'));
		assert.equal(settings.network.allowLocalBinding, true);

		// Backends whose CLIs bind a loopback listener declare it in shipped config.
		assert.equal(cfg.backends.antigravity?.allowLocalBinding, true);
		assert.equal(cfg.backends['opencode-openrouter-free']?.allowLocalBinding, true);
		assert.ok(cfg.backends['claude-sub']?.allowWriteDirs?.includes('~/.claude.json'));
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
							isolate: false,
						},
						{
							id: 'downstream',
							title: 'Downstream council',
							role: 'juror',
							prompt: 'review nothing',
							dependsOn: ['upstream'],
							isolate: false,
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
