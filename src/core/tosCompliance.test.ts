import assert from 'node:assert/strict';
import test from 'node:test';
import { executeAgent, resetTosRuntimeTrackers, runTaskWithIsolation } from './runner';
import { HubStore, loadConfig } from './store';
import {
	auditHubConfigTosCompliance,
	classifyProviderError,
	detectAntigravityClause6Violation,
	evaluateAgentTosGuard,
	getHarnessTosPolicy,
	hasAntigravityCustomAgentFlag,
	isOfficialAntigravityBinary,
	parseQuotaResetMs,
	parseRetryAfterMs,
} from './tosCompliance';

test('Default cross-harness-official-cli mode allows user-initiated multi-harness coordination while blocking cron and git-hook without API keys', () => {
	const cfg = loadConfig();
	const cleanEnv: NodeJS.ProcessEnv = {};

	for (const agentId of ['claude-sub', 'antigravity', 'opencode-go', 'copilot', 'pi']) {
		const aCfg = cfg.backends[agentId];
		assert.ok(aCfg, `Expected agent ${agentId} in config/agents.json`);

		// Unattended background triggers remain strictly blocked without pay-as-you-go API keys
		for (const origin of ['cron', 'git-hook'] as const) {
			const check = evaluateAgentTosGuard(agentId, aCfg, {
				origin,
				mode: 'cross-harness-official-cli',
				env: cleanEnv,
			});
			assert.equal(
				check.allowed,
				false,
				`${agentId} must be blocked for origin=${origin} without API key`,
			);
			assert.equal(check.billingDetected, 'subscription');
		}

		// User-initiated interactive & cross-harness coordination (race, council, dag, benchmark)
		// is permitted via official binaries serialized by per-vendor FIFO queue
		for (const origin of [
			'interactive',
			'race',
			'council-member',
			'dag-node',
			'shadow-benchmark',
		] as const) {
			const check = evaluateAgentTosGuard(agentId, aCfg, {
				origin,
				mode: 'cross-harness-official-cli',
				env: cleanEnv,
				managedByHarnessQueue: true,
			});
			assert.equal(
				check.allowed,
				true,
				`${agentId} should be allowed for user-initiated origin=${origin} in cross-harness-official-cli mode`,
			);
		}
	}
});

test('Strict strict-api-only mode blocks race, council-member, dag-node, and shadow-benchmark on consumer subscriptions without API keys', () => {
	const cfg = loadConfig();
	const cleanEnv: NodeJS.ProcessEnv = {};

	for (const agentId of ['claude-sub', 'antigravity', 'opencode-go', 'copilot', 'pi']) {
		const aCfg = cfg.backends[agentId];
		assert.ok(aCfg, `Expected agent ${agentId} in config/agents.json`);

		for (const origin of [
			'cron',
			'git-hook',
			'race',
			'council-member',
			'dag-node',
			'shadow-benchmark',
		] as const) {
			const check = evaluateAgentTosGuard(agentId, aCfg, {
				origin,
				mode: 'strict-api-only',
				env: cleanEnv,
			});
			assert.equal(
				check.allowed,
				false,
				`${agentId} must be blocked for origin=${origin} in strict-api-only mode`,
			);
			assert.equal(check.billingDetected, 'subscription');
		}
	}
});

test('ToS guard allows automation when official pay-as-you-go API key is present and always allows local layers', () => {
	const cfg = loadConfig();

	const claudeWithApiKey = evaluateAgentTosGuard('claude-sub', cfg.backends['claude-sub'], {
		origin: 'cron',
		env: { ANTHROPIC_API_KEY: 'sk-ant-test-key' },
	});
	assert.equal(claudeWithApiKey.allowed, true);
	assert.equal(claudeWithApiKey.billingDetected, 'api-key');

	const piWithByok = evaluateAgentTosGuard('pi', cfg.backends.pi, {
		origin: 'council-member',
		mode: 'strict-api-only',
		env: { OPENAI_API_KEY: 'sk-openai-test-key' },
	});
	assert.equal(piWithByok.allowed, true);
	assert.equal(piWithByok.billingDetected, 'api-key');

	const localCron = evaluateAgentTosGuard('local-llm', cfg.backends['local-llm'], {
		origin: 'cron',
		env: {},
	});
	assert.equal(localCron.allowed, true);
	assert.equal(localCron.billingDetected, 'local');
});

test('ToS guard blocks nested CLAUDECODE recursion, concurrency bursts, and rapid-fire pacing violations', () => {
	const cfg = loadConfig();

	const nested = evaluateAgentTosGuard('claude-sub', cfg.backends['claude-sub'], {
		origin: 'interactive',
		env: { CLAUDECODE: '1' },
	});
	assert.equal(nested.allowed, false);
	assert.equal(nested.code, 'nested_claude_session');

	const concurrent = evaluateAgentTosGuard('antigravity', cfg.backends.antigravity, {
		origin: 'interactive',
		env: {},
		activeConcurrency: 1,
	});
	assert.equal(concurrent.allowed, false);
	assert.equal(concurrent.code, 'concurrency_limit');

	const rapidOpenRouter = evaluateAgentTosGuard(
		'openrouter-free',
		cfg.backends['openrouter-free'],
		{
			origin: 'interactive',
			env: {},
			msSinceLastCall: 500,
		},
	);
	assert.equal(rapidOpenRouter.allowed, false);
	assert.equal(rapidOpenRouter.code, 'min_interval_pacing');
});

test('classifyProviderError detects 401/403 ToS lockouts and OpenRouter free-tier exhaustion with immediate abort', () => {
	const claudeAuth = classifyProviderError(
		'claude-code',
		401,
		'This credential is only authorized for use with Claude Code',
	);
	assert.equal(claudeAuth.category, 'tos_or_auth_lockout');
	assert.equal(claudeAuth.abortRemainingChain, true);
	assert.equal(claudeAuth.immediateTrip, true);
	assert.ok(claudeAuth.recommendedCooldownMs >= 1_800_000);

	const agy403 = classifyProviderError('antigravity', 403, 'PERMISSION_DENIED: Account suspended');
	assert.equal(agy403.category, 'tos_or_auth_lockout');
	assert.equal(agy403.abortRemainingChain, true);
	assert.match(agy403.reason, /Clause 6/i);
	assert.match(agy403.reason, /Gmail\/Drive\/Photos/i);
	assert.match(agy403.reason, /myaccount\.google\.com\/permissions/i);

	const orFreeDaily = classifyProviderError(
		'openrouter',
		429,
		'Rate limit exceeded: free-models-per-day',
	);
	assert.equal(orFreeDaily.category, 'gateway_quota_exhausted');
	assert.equal(orFreeDaily.abortRemainingChain, true);

	const copilotRate = classifyProviderError('copilot', 429, 'user_model_rate_limited');
	assert.equal(copilotRate.category, 'gateway_quota_exhausted');
	assert.equal(copilotRate.abortRemainingChain, true);
});

test('classifyProviderError separates subscription quotas, permanent key limits, and local infra failures from ToS lockouts', () => {
	// Claude subscription weekly limit: quota horizon, not a 300s generic breaker trip.
	const weekly = classifyProviderError(
		'claude-code',
		null,
		"Exit 1: You've hit your weekly limit · resets 1am (Europe/Prague)",
	);
	assert.equal(weekly.category, 'gateway_quota_exhausted');
	assert.equal(weekly.immediateTrip, true);
	assert.ok(weekly.recommendedCooldownMs >= 60_000 && weekly.recommendedCooldownMs <= 86_400_000);

	// OpenCode Go monthly usage limit with an explicit relative reset.
	const monthly = classifyProviderError(
		'opencode',
		429,
		'429: {"type":"GoUsageLimitError","message":"OpenCode Go usage limit reached (monthly, resets in 5d 16h). Turn on Use balance to keep going."}',
	);
	assert.equal(monthly.category, 'gateway_quota_exhausted');
	assert.equal(monthly.recommendedCooldownMs, 5 * 86_400_000 + 16 * 3_600_000);

	// Permanent per-key limit behind a 403 must not be mislabelled a ToS lockout.
	const permanentKey = classifyProviderError(
		'openrouter',
		403,
		'403 Key limit exceeded (total limit). $0.00 of $0.00 used; does not reset. Limit: Per-API key limit.',
	);
	assert.equal(permanentKey.category, 'gateway_quota_exhausted');
	assert.equal(permanentKey.recommendedCooldownMs, 86_400_000);
	assert.match(permanentKey.reason, /does not reset/i);

	// Local sandbox/daemon failures are infra errors however the vendor phrases them.
	const fsDenied = classifyProviderError(
		'opencode',
		null,
		'Exit 1: PlatformError: PermissionDenied: FileSystem.open (/Users/x/.local/share/opencode/log/opencode.log)',
	);
	assert.equal(fsDenied.category, 'transient');

	const daemonPassword = classifyProviderError(
		'opencode',
		null,
		'Error: Server at http://127.0.0.1:4096 requires a password; set OPENCODE_PASSWORD',
	);
	assert.equal(daemonPassword.category, 'transient');

	const logEperm = classifyProviderError(
		'antigravity',
		null,
		'Failed to redirect output for CLI: opening log file: open /Users/x/.gemini/antigravity-cli/log/cli.log: operation not permitted',
	);
	assert.equal(logEperm.category, 'transient');

	assert.equal(parseQuotaResetMs('resets in 2h 30m'), 2 * 3_600_000 + 30 * 60_000);
	assert.equal(parseQuotaResetMs('no reset horizon here'), null);
});

test('parseRetryAfterMs parses numeric seconds, HTTP dates, and X-RateLimit-Reset headers safely', () => {
	assert.equal(parseRetryAfterMs({ 'Retry-After': '45' }), 45_000);
	// Clamps very small values up to 5s minimum
	assert.equal(parseRetryAfterMs({ 'retry-after': '1' }), 5_000);

	const futureDate = new Date(Date.now() + 30_000).toUTCString();
	const parsedDate = parseRetryAfterMs({ 'Retry-After': futureDate });
	assert.ok(parsedDate !== null && parsedDate >= 20_000 && parsedDate <= 35_000);

	const futureEpochSec = String(Math.floor(Date.now() / 1000) + 120);
	const parsedReset = parseRetryAfterMs({ 'X-RateLimit-Reset': futureEpochSec });
	assert.ok(parsedReset !== null && parsedReset >= 110_000 && parsedReset <= 125_000);
});

test('Multi-harness config/agents.json passes ToS audit in cross-harness-official-cli mode and rejects same-vendor duplicate fan-out', () => {
	const cfg = loadConfig();
	const report = auditHubConfigTosCompliance(cfg, {});

	assert.equal(report.coordinationMode, 'cross-harness-official-cli');
	assert.equal(report.summary.violation, 0);
	assert.ok(report.harnesses.length >= 9);
	assert.equal(cfg.backends['claude-sub'].unsetEnv, undefined);
	assert.ok(cfg.backends['openrouter-free'].quota !== undefined);
	assert.ok(cfg.roleProfiles.reviewer.members?.includes('claude-sub'));
	assert.ok(cfg.roleProfiles.reviewer.members?.includes('antigravity'));
	assert.ok(cfg.roleProfiles.reviewer.members?.includes('opencode-go'));

	// Duplicate same-vendor subscription agents in reviewer.members MUST fail audit
	const dupCfg = structuredClone(cfg);
	dupCfg.backends['claude-sub-2'] = { ...dupCfg.backends['claude-sub'] };
	dupCfg.roleProfiles.reviewer.members = ['claude-sub', 'claude-sub-2', 'local-llm'];
	const dupReport = auditHubConfigTosCompliance(dupCfg, {}, 'cross-harness-official-cli');
	assert.ok(dupReport.summary.violation >= 1);

	// Strict mode flags subscription agents in council/race until API keys or mode switch
	const strictReport = auditHubConfigTosCompliance(cfg, {}, 'strict-api-only');
	assert.equal(strictReport.coordinationMode, 'strict-api-only');
	assert.ok(strictReport.summary.violation >= 1);

	// HubStore persists explicit ToS coordination mode
	const s = new HubStore(':memory:');
	try {
		assert.equal(s.getTosCoordinationMode(), 'cross-harness-official-cli');
		s.setTosCoordinationMode('strict-api-only');
		assert.equal(s.getTosCoordinationMode(), 'strict-api-only');
	} finally {
		s.close();
	}
});

test('A cron job never starts a CLI on this computer: in a VM it needs consent, elsewhere the ToS guard stops it', async () => {
	resetTosRuntimeTrackers();
	const s = new HubStore(':memory:');
	const prevKeys = {
		ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
		GEMINI_API_KEY: process.env.GEMINI_API_KEY,
		GOOGLE_API_KEY: process.env.GOOGLE_API_KEY,
		OPENAI_API_KEY: process.env.OPENAI_API_KEY,
		OPENCODE_API_KEY: process.env.OPENCODE_API_KEY,
		OPENCODE_ZEN_API_KEY: process.env.OPENCODE_ZEN_API_KEY,
		OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
	};
	for (const k of Object.keys(prevKeys)) {
		delete process.env[k];
	}

	try {
		const cfg = structuredClone(loadConfig());
		cfg.roleProfiles.architect = {
			...cfg.roleProfiles.architect,
			backends: ['antigravity', 'claude-sub', 'pi', 'opencode-go', 'copilot', 'local-simulator'],
		};
		const nightly = (contextId: string) =>
			runTaskWithIsolation(
				cfg,
				{
					role: 'architect',
					prompt: 'Nightly architecture review',
					contextId,
					sourceHarness: 'ui',
					executionOrigin: 'cron',
					readOnly: true,
				},
				{},
				s,
			);
		const inVm = await nightly('ctx-cron-vm');
		assert.equal(inVm.handledBy, 'local-simulator');
		assert.equal(inVm.fallbackTrace?.length, 5);
		for (const why of inVm.fallbackTrace ?? []) assert.match(why, /not allowed to work unattended/);

		s.setTosCoordinationMode('strict-api-only');
		const strict = await nightly('ctx-cron-strict');
		assert.equal(strict.handledBy, 'local-simulator');
		assert.ok(strict.fallbackTrace?.some((why) => /claude-sub.*unattended cron/.test(why)));
		s.setTosCoordinationMode('cross-harness-official-cli');

		for (const backend of Object.values(cfg.backends)) {
			if (backend.type !== 'cli') continue;
			backend.place = { read: 'host', write: 'host' };
			delete backend.vm;
		}
		const res = await nightly('ctx-cron-tos');
		assert.equal(res.ok, true);
		assert.equal(res.handledBy, 'local-simulator');

		const events = s.queryEvents({ contextId: 'ctx-cron-tos', limit: 50 });
		const blockedAgents = new Set(
			events.filter((e) => e.eventType === 'tos.blocked').map((e) => e.agentId),
		);
		assert.ok(blockedAgents.has('claude-sub'));
		assert.ok(blockedAgents.has('antigravity'));
		assert.ok(blockedAgents.has('opencode-go'));
		assert.ok(blockedAgents.has('copilot'));

		// Also verify force: true does NOT bypass ToS/quota guard on external cloud harness
		s.tripBreaker('claude-sub', 'test lockout', 300);
		const forced = await executeAgent(
			cfg,
			'claude-sub',
			{
				prompt: 'Pokus o force bypass',
				contextId: 'ctx-force-test',
				force: true,
				executionOrigin: 'interactive',
			},
			{},
			s,
		);
		assert.equal(forced.ok, false);
		assert.equal(forced.skipped, true);
		assert.match(forced.text, /circuit OPEN/i);
	} finally {
		for (const [k, v] of Object.entries(prevKeys)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		resetTosRuntimeTrackers();
		s.close();
	}
});

test('Updated Google Antigravity Clause 6 enforces unmodified agy binary, blocks raw proxy/OAuth shims, warns on --agent 4x quota burn, and aligns 5h quota window', () => {
	const cfg = loadConfig();
	const agyPolicy = getHarnessTosPolicy('antigravity');

	assert.equal(agyPolicy.riskLevel, 'medium');
	assert.equal(cfg.backends.antigravity.quota?.windowMinutes, 300);
	assert.equal(isOfficialAntigravityBinary('agy'), true);
	assert.equal(isOfficialAntigravityBinary('/usr/local/bin/agy'), true);
	assert.equal(isOfficialAntigravityBinary('C:\\Tools\\agy.exe'), true);
	assert.equal(isOfficialAntigravityBinary('antigravity-proxy'), false);
	assert.equal(isOfficialAntigravityBinary('node'), false);

	// Clean default antigravity config passes Clause 6 without violation or warning
	assert.equal(detectAntigravityClause6Violation(cfg.backends.antigravity), null);
	assert.equal(hasAntigravityCustomAgentFlag(cfg.backends.antigravity.args), false);

	// 1. Non-official wrapper binary must fail both runtime guard and static audit
	const proxyBinCfg = structuredClone(cfg);
	proxyBinCfg.backends.antigravity.cmd = 'agy-oauth-proxy';
	const runtimeProxyCheck = evaluateAgentTosGuard('antigravity', proxyBinCfg.backends.antigravity, {
		origin: 'interactive',
		mode: 'cross-harness-official-cli',
		env: {},
		managedByHarnessQueue: true,
	});
	assert.equal(runtimeProxyCheck.allowed, false);
	assert.equal(runtimeProxyCheck.code, 'unofficial_binary_or_proxy_prohibited');

	const proxyAudit = auditHubConfigTosCompliance(proxyBinCfg, {});
	const agyProxyRow = proxyAudit.harnesses.find((h) => h.harness === 'antigravity');
	assert.equal(agyProxyRow?.status, 'violation');

	// 2. OAuth token extraction env var must fail Clause 6 check
	const oauthShimCfg = structuredClone(cfg);
	oauthShimCfg.backends.antigravity.env = { ANTIGRAVITY_OAUTH_TOKEN: 'ya29.fake' };
	const oauthAudit = auditHubConfigTosCompliance(oauthShimCfg, {});
	const agyOauthRow = oauthAudit.harnesses.find((h) => h.harness === 'antigravity');
	assert.equal(agyOauthRow?.status, 'violation');

	// 3. Custom --agent flag emits advisory warning about ~4x quota multiplier (agy v1.5.17+)
	const customAgentCfg = structuredClone(cfg);
	customAgentCfg.backends.antigravity.args = ['-p', '{prompt}', '--agent', 'architect-custom'];
	assert.equal(hasAntigravityCustomAgentFlag(customAgentCfg.backends.antigravity.args), true);
	const customAgentAudit = auditHubConfigTosCompliance(customAgentCfg, {});
	const agyCustomRow = customAgentAudit.harnesses.find((h) => h.harness === 'antigravity');
	assert.equal(agyCustomRow?.status, 'warning');
	assert.ok(agyCustomRow?.findings.some((f) => f.severity === 'warn' && /4[x×]/i.test(f.message)));
});
