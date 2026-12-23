import type {
	ExecutionOrigin,
	ExecutorBackendConfig,
	HarnessId,
	HubConfig,
	TosCoordinationMode,
} from './types';

export const DEFAULT_TOS_COORDINATION_MODE: TosCoordinationMode = 'cross-harness-official-cli';

export type TosRiskLevel = 'high' | 'medium' | 'low' | 'none';

export type TosBillingMode =
	| 'consumer-subscription'
	| 'api-key-byok'
	| 'free-api-tier'
	| 'local-offline'
	| 'protocol';

export type TosBlockCode =
	| 'unattended_cron_prohibited'
	| 'git_hook_prohibited'
	| 'parallel_race_prohibited'
	| 'council_fanout_prohibited'
	| 'dag_fanout_prohibited'
	| 'shadow_benchmark_prohibited'
	| 'same_harness_fanout_prohibited'
	| 'unofficial_binary_or_proxy_prohibited'
	| 'nested_claude_session'
	| 'concurrency_limit'
	| 'min_interval_pacing';

export interface HarnessTosGuardrails {
	/** Whether unattended scheduled cron jobs may invoke this harness without a pay-as-you-go API key. */
	allowUnattendedCron: boolean;
	/** Whether git-hook automation may invoke this harness without a pay-as-you-go API key. */
	allowGitHookTrigger: boolean;
	/** Whether speculative hedged race calls (which may abort mid-stream) are permitted. */
	allowParallelRace: boolean;
	/** Whether parallel council member fan-out is permitted. */
	allowCouncilFanout: boolean;
	/** Whether parallel Shadow A/B benchmarking is permitted on consumer subscription credentials. */
	allowShadowBenchmark: boolean;
	/** Whether `force: true` is ever allowed to bypass quota/breaker guards (always false for cloud providers). */
	allowForceBypassQuota: boolean;
	/** Maximum simultaneous in-flight invocations per agent to prevent bot/account-sharing flags. */
	maxConcurrentCalls: number;
	/** Minimum delay (ms) between consecutive invocations for human-paced compliance / RPM limits. */
	minIntervalMs: number;
	/** Env vars indicating official pay-as-you-go API key billing instead of consumer subscription OAuth. */
	apiKeyEnvVars: string[];
	/** Official CLI binary required (never extract or proxy OAuth tokens directly over HTTP). */
	requiresOfficialBinaryOnly: boolean;
}

export interface HarnessTosPolicy {
	harness: HarnessId;
	name: string;
	vendor: string;
	riskLevel: TosRiskLevel;
	defaultBillingMode: TosBillingMode;
	policySummary: string;
	officialAccessRule: string;
	prohibitedPatterns: string[];
	safeAlternatives: string[];
	guardrails: HarnessTosGuardrails;
}

export interface TosGuardEvaluation {
	allowed: boolean;
	code?: TosBlockCode;
	reason?: string;
	recommendation?: string;
	billingDetected: 'api-key' | 'subscription' | 'free-tier' | 'local';
}

export interface ProviderErrorClassification {
	category: 'tos_or_auth_lockout' | 'gateway_quota_exhausted' | 'rate_limit' | 'transient';
	abortRemainingChain: boolean;
	immediateTrip: boolean;
	recommendedCooldownMs: number;
	reason: string;
}

export interface TosAuditFinding {
	severity: 'pass' | 'warn' | 'fail';
	scope: string;
	harness: HarnessId;
	message: string;
	remediation?: string;
}

export interface HarnessTosAuditRow {
	harness: HarnessId;
	name: string;
	vendor: string;
	riskLevel: TosRiskLevel;
	billingDetected: 'api-key' | 'subscription' | 'free-tier' | 'local' | 'protocol';
	configuredAgents: string[];
	status: 'compliant' | 'warning' | 'violation';
	guardrails: HarnessTosGuardrails;
	officialAccessRule: string;
	prohibitedPatterns: string[];
	safeAlternatives: string[];
	findings: TosAuditFinding[];
}

export interface HubTosAuditReport {
	auditedAt: string;
	coordinationMode: TosCoordinationMode;
	overallStatus: 'compliant' | 'warning' | 'violation';
	summary: {
		compliant: number;
		warning: number;
		violation: number;
	};
	harnesses: HarnessTosAuditRow[];
	findings: TosAuditFinding[];
}

export const TOS_AUDIT_HARNESS_ORDER: readonly HarnessId[] = [
	'claude-code',
	'antigravity',
	'opencode',
	'pi',
	'copilot',
	'amp',
	'codex',
	'openrouter',
	'local-llm',
	'hub-simulator',
	'acp',
];

const PROTOCOL_DEFAULT_GUARDRAILS: HarnessTosGuardrails = {
	allowUnattendedCron: true,
	allowGitHookTrigger: true,
	allowParallelRace: true,
	allowCouncilFanout: true,
	allowShadowBenchmark: true,
	allowForceBypassQuota: false,
	maxConcurrentCalls: 4,
	minIntervalMs: 0,
	apiKeyEnvVars: [],
	requiresOfficialBinaryOnly: false,
};

export const HARNESS_TOS_POLICIES: Record<HarnessId, HarnessTosPolicy> = {
	'claude-code': {
		harness: 'claude-code',
		name: 'Claude Code',
		vendor: 'Anthropic',
		riskLevel: 'high',
		defaultBillingMode: 'consumer-subscription',
		policySummary:
			'Anthropic requires OAuth subscriptions (Pro/Max) to be used exclusively through the unmodified official claude binary. In multi-harness coordination mode, the hub invokes the official binary at most 1x concurrently via a FIFO queue with human-paced delays; unattended cron/git-hook loops without ANTHROPIC_API_KEY remain prohibited.',
		officialAccessRule:
			'Unmodified official claude -p binary (max 1 concurrent call via FIFO queue for user-initiated queries including cross-harness council/race/DAG), or ANTHROPIC_API_KEY for unattended cron.',
		prohibitedPatterns: [
			'Extracting or proxying Claude Pro/Max OAuth tokens into third-party or custom HTTP clients',
			'Unattended cron loops, git hooks, or duplicate parallel calls on the same subscription without ANTHROPIC_API_KEY',
			'Unsetting CLAUDECODE to bypass recursive execution protection',
			'Bypassing quotas and circuit breakers with force=true after 401/403/429 errors',
		],
		safeAlternatives: [
			'Use the official claude binary via the per-vendor FIFO queue (max 1 concurrent run / account) alongside other official harnesses',
			'Set ANTHROPIC_API_KEY (Console API) for unattended cron or use local-llm (Ollama)',
		],
		guardrails: {
			allowUnattendedCron: false,
			allowGitHookTrigger: false,
			allowParallelRace: false,
			allowCouncilFanout: false,
			allowShadowBenchmark: false,
			allowForceBypassQuota: false,
			maxConcurrentCalls: 1,
			minIntervalMs: 2500,
			apiKeyEnvVars: ['ANTHROPIC_API_KEY'],
			requiresOfficialBinaryOnly: true,
		},
	},
	antigravity: {
		harness: 'antigravity',
		name: 'Google Antigravity (agy)',
		vendor: 'Google',
		riskLevel: 'medium',
		defaultBillingMode: 'consumer-subscription',
		policySummary:
			'Updated Google Antigravity Additional Terms (Clause 6) explicitly permit the unmodified official agy binary via supported interfaces (headless agy -p, subagent calls from another harness, ACP UI wrapper, MCP/MCP Apps). Extracting OAuth tokens, repurposing as a raw model proxy, and account sharing/pooling remain prohibited. Any suspension applies solely to Antigravity access (with official appeal) without affecting the broader Google account (Gmail/Drive/Photos).',
		officialAccessRule:
			'Exclusively unmodified official agy -p binary via supported interfaces (subagent, ACP, MCP Apps) with FIFO queue (max 1 concurrent call / account, 5h quota window for Pro/Ultra); use GEMINI_API_KEY / Vertex AI for unattended cron.',
		prohibitedPatterns: [
			'Extracting or forwarding Antigravity OAuth tokens and credentials into unofficial clients or shims outside the official runtime',
			'Modifying/bypassing the runtime or using the Antigravity harness as a raw model proxy for an external agent loop',
			'Sharing, pooling, or reselling individual entitlements across multiple users or rotating multiple Google accounts',
			'Unattended cron loops, git hooks on a consumer plan, and retries after 403 Permission Denied (do not bypass via force=true)',
		],
		safeAlternatives: [
			'Invoke unmodified agy -p as a subagent via per-vendor FIFO queue (max 1 concurrent run) alongside other official harnesses; prefer AGENTS.md / SKILL.md over --agent (~4x quota consumption since v1.5.17)',
			'Use GEMINI_API_KEY (Google AI Studio) / Vertex AI or local-llm for unattended cron; telemetry can be disabled and credit consumption capped in Antigravity settings (useAiCredits: false)',
		],
		guardrails: {
			allowUnattendedCron: false,
			allowGitHookTrigger: false,
			allowParallelRace: false,
			allowCouncilFanout: false,
			allowShadowBenchmark: false,
			allowForceBypassQuota: false,
			maxConcurrentCalls: 1,
			minIntervalMs: 3000,
			apiKeyEnvVars: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
			requiresOfficialBinaryOnly: true,
		},
	},
	opencode: {
		harness: 'opencode',
		name: 'OpenCode (Go / Zen)',
		vendor: 'Anomaly / OpenCode',
		riskLevel: 'medium',
		defaultBillingMode: 'consumer-subscription',
		policySummary:
			'OpenCode Go enforces rolling limits (20% budget per 5h, 50% weekly) and requires standard coding-agent patterns with a stable session ID. The hub serializes concurrent sessions into a FIFO queue (1 run / vendor) and binds the warm daemon strictly to 127.0.0.1.',
		officialAccessRule:
			'Official opencode CLI with local opencode serve --hostname 127.0.0.1, --session, and FIFO queue; switch to OpenCode Zen or BYOK for unattended cron.',
		prohibitedPatterns: [
			'Binding opencode serve to a public interface (0.0.0.0) or sharing a personal Go subscription',
			'Unattended cron or duplicate concurrent calls on the same Go subscription without an API key',
			'Using unofficial third-party OAuth plugins (Claude/Antigravity/Copilot) inside OpenCode',
		],
		safeAlternatives: [
			'Run opencode in parallel with other official harnesses (1 run / vendor via FIFO queue)',
			'OpenCode Zen / Console (pay-as-you-go) or local-llm (Ollama) for unattended cron',
		],
		guardrails: {
			allowUnattendedCron: false,
			allowGitHookTrigger: false,
			allowParallelRace: false,
			allowCouncilFanout: false,
			allowShadowBenchmark: false,
			allowForceBypassQuota: false,
			maxConcurrentCalls: 1,
			minIntervalMs: 1500,
			apiKeyEnvVars: ['OPENCODE_API_KEY', 'OPENCODE_ZEN_API_KEY'],
			requiresOfficialBinaryOnly: true,
		},
	},
	pi: {
		harness: 'pi',
		name: 'Pi Coding Agent',
		vendor: 'Pi (MIT Open Source)',
		riskLevel: 'medium',
		defaultBillingMode: 'api-key-byok',
		policySummary:
			'Pi is open-source (MIT) with no built-in ban system, but remains subject to the upstream model provider terms. The hub serializes it through a FIFO queue and requires an official BYOK API key instead of consumer OAuth for unattended cron.',
		officialAccessRule:
			'Official pi --print with FIFO queue (1 concurrent run without a BYOK key) and an official API key (BYOK) for unattended automation.',
		prohibitedPatterns: [
			'Using consumer OAuth login in Pi for unattended cron or git hooks',
			'Concurrent burst calls on the same account without a configured API key (BYOK)',
		],
		safeAlternatives: [
			'Configure an explicit API key (ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, or OPENROUTER_API_KEY)',
			'Use local-llm via a local Ollama endpoint for zero account risk',
		],
		guardrails: {
			allowUnattendedCron: false,
			allowGitHookTrigger: false,
			allowParallelRace: false,
			allowCouncilFanout: false,
			allowShadowBenchmark: false,
			allowForceBypassQuota: false,
			maxConcurrentCalls: 1,
			minIntervalMs: 1500,
			apiKeyEnvVars: [
				'ANTHROPIC_API_KEY',
				'OPENAI_API_KEY',
				'GEMINI_API_KEY',
				'OPENROUTER_API_KEY',
			],
			requiresOfficialBinaryOnly: true,
		},
	},
	copilot: {
		harness: 'copilot',
		name: 'GitHub Copilot',
		vendor: 'GitHub / Microsoft',
		riskLevel: 'high',
		defaultBillingMode: 'consumer-subscription',
		policySummary:
			'GitHub Acceptable Use Policy prohibits "excessive automated bulk activity". The hub runs only the official copilot CLI via a FIFO queue (max 1 concurrent call, 3s spacing), blocks unattended cron, and applies long backoff after 429 responses.',
		officialAccessRule:
			'Only official copilot CLI / VS Code MCP for human-paced requests (max 1 concurrent run via FIFO queue) with human diff approval.',
		prohibitedPatterns: [
			'Unattended cron jobs, git hooks, or autonomous /yolo loops without human approval',
			'Duplicate parallel burst calls across a single Copilot account',
			'Extracting or proxying Copilot OAuth tokens into unofficial tools',
			'Repeated requests after HTTP 429 (user_model_rate_limited) without long backoff',
		],
		safeAlternatives: [
			'Use GitHub Copilot as a separate official harness (e.g. review synthesis or fallback) via the FIFO queue',
			'Route automated cron jobs to local-llm or paid API keys',
		],
		guardrails: {
			allowUnattendedCron: false,
			allowGitHookTrigger: false,
			allowParallelRace: false,
			allowCouncilFanout: false,
			allowShadowBenchmark: false,
			allowForceBypassQuota: false,
			maxConcurrentCalls: 1,
			minIntervalMs: 3000,
			apiKeyEnvVars: [],
			requiresOfficialBinaryOnly: true,
		},
	},
	amp: {
		harness: 'amp',
		name: 'Sourcegraph Amp',
		vendor: 'Sourcegraph',
		riskLevel: 'medium',
		defaultBillingMode: 'api-key-byok',
		policySummary:
			'Sourcegraph Amp CLI is subject to Sourcegraph account and model provider terms. The hub serializes invocations via a FIFO queue (max 1 concurrent run without AMP_API_KEY) and blocks unattended cron on user OAuth login.',
		officialAccessRule:
			'Exclusively official amp binary via FIFO queue (max 1 concurrent run); use AMP_API_KEY or local-llm for unattended cron.',
		prohibitedPatterns: [
			'Unattended cron loops and git hooks without an explicit AMP_API_KEY',
			'Extracting OAuth sessions or unauthorized parallel burst calls',
		],
		safeAlternatives: [
			'Set AMP_API_KEY for automated runs',
			'Use local-llm (Ollama) or another API-key harness for unattended tasks',
		],
		guardrails: {
			allowUnattendedCron: false,
			allowGitHookTrigger: false,
			allowParallelRace: false,
			allowCouncilFanout: false,
			allowShadowBenchmark: false,
			allowForceBypassQuota: false,
			maxConcurrentCalls: 1,
			minIntervalMs: 1500,
			apiKeyEnvVars: ['AMP_API_KEY'],
			requiresOfficialBinaryOnly: true,
		},
	},
	codex: {
		harness: 'codex',
		name: 'OpenAI Codex CLI',
		vendor: 'OpenAI',
		riskLevel: 'medium',
		defaultBillingMode: 'consumer-subscription',
		policySummary:
			'OpenAI Codex CLI signed in via a ChatGPT subscription is subject to account limits and anti-abuse rules. The hub invokes only the official codex binary via a FIFO queue (max 1 concurrent call, 2s spacing) and requires OPENAI_API_KEY for unattended cron.',
		officialAccessRule:
			'Official codex CLI via per-vendor FIFO queue for interactive queries; set OPENAI_API_KEY for unattended cron and parallel runs.',
		prohibitedPatterns: [
			'Unattended cron jobs or git hooks over a ChatGPT OAuth subscription without OPENAI_API_KEY',
			'Extracting OAuth tokens from ~/.codex or duplicate parallel calls',
		],
		safeAlternatives: [
			'Set OPENAI_API_KEY (platform.openai.com) for unattended tasks',
			'Use local-llm (Ollama) for offline automation',
		],
		guardrails: {
			allowUnattendedCron: false,
			allowGitHookTrigger: false,
			allowParallelRace: false,
			allowCouncilFanout: false,
			allowShadowBenchmark: false,
			allowForceBypassQuota: false,
			maxConcurrentCalls: 1,
			minIntervalMs: 2000,
			apiKeyEnvVars: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
			requiresOfficialBinaryOnly: true,
		},
	},
	openrouter: {
		harness: 'openrouter',
		name: 'OpenRouter (:free API)',
		vendor: 'OpenRouter',
		riskLevel: 'low',
		defaultBillingMode: 'free-api-tier',
		policySummary:
			'OpenRouter `:free` models enforce a global 20 RPM and 50 RPD limit (1,000 RPD with >= $10 credit). Failed requests count toward the daily limit; rotating multiple accounts or keys to bypass limits is prohibited.',
		officialAccessRule:
			'Single legitimate OPENROUTER_API_KEY with HTTP-Referer and X-Title headers, honoring Retry-After and immediately aborting the chain on global free-tier 429.',
		prohibitedPatterns: [
			'Rotating multiple OpenRouter accounts or API keys to bypass the 20 RPM / 50 RPD limit',
			'Cascading through additional `:free` models after a global gateway 429 error (burns daily quota)',
			'Ignoring Retry-After / X-RateLimit-Reset headers or exceeding 20 RPM',
		],
		safeAlternatives: [
			'Adding $10 credit unlocks 1,000 RPD for `:free` models',
			'Automatic fallback to local-llm when the daily limit is exhausted',
		],
		guardrails: {
			allowUnattendedCron: true,
			allowGitHookTrigger: true,
			allowParallelRace: true,
			allowCouncilFanout: true,
			allowShadowBenchmark: true,
			allowForceBypassQuota: false,
			maxConcurrentCalls: 2,
			minIntervalMs: 3100, // Strictly <= 20 RPM free-tier gateway limit
			apiKeyEnvVars: ['OPENROUTER_API_KEY'],
			requiresOfficialBinaryOnly: false,
		},
	},
	'local-llm': {
		harness: 'local-llm',
		name: 'Local LLM (Ollama / LM Studio)',
		vendor: 'Local host (127.0.0.1)',
		riskLevel: 'none',
		defaultBillingMode: 'local-offline',
		policySummary:
			'100% local execution over loopback (SSRF-protected) without a cloud account. Zero account ban risk; suitable for unattended cron, git hooks, race, council, and A/B benchmarks.',
		officialAccessRule:
			'Local OpenAI-compatible endpoint (`127.0.0.1` / `localhost`); comply with specific model weight licenses (Apache-2.0 / Llama Community License) for commercial distribution.',
		prohibitedPatterns: [
			'Pointing LOCAL_LLM_BASE_URL to remote unverified proxy servers (blocked by SSRF guard)',
		],
		safeAlternatives: ['Default safe target layer for all automated tasks'],
		guardrails: {
			allowUnattendedCron: true,
			allowGitHookTrigger: true,
			allowParallelRace: true,
			allowCouncilFanout: true,
			allowShadowBenchmark: true,
			allowForceBypassQuota: true,
			maxConcurrentCalls: 4,
			minIntervalMs: 0,
			apiKeyEnvVars: [],
			requiresOfficialBinaryOnly: false,
		},
	},
	'hub-simulator': {
		harness: 'hub-simulator',
		name: 'Hub Simulator',
		vendor: 'Local Agent Hub Core',
		riskLevel: 'none',
		defaultBillingMode: 'local-offline',
		policySummary:
			'Deterministic local simulator in Node.js memory with zero network calls. Zero ToS violation risk.',
		officialAccessRule: 'Built-in offline fallback and testing layer.',
		prohibitedPatterns: [],
		safeAlternatives: ['Safe testing of fallbacks, handoff, cron, and diff review'],
		guardrails: {
			allowUnattendedCron: true,
			allowGitHookTrigger: true,
			allowParallelRace: true,
			allowCouncilFanout: true,
			allowShadowBenchmark: true,
			allowForceBypassQuota: true,
			maxConcurrentCalls: 16,
			minIntervalMs: 0,
			apiKeyEnvVars: [],
			requiresOfficialBinaryOnly: false,
		},
	},
	acp: {
		harness: 'acp',
		name: 'ACP Editor (Zed / JetBrains / VS Code)',
		vendor: 'Agent Client Protocol v1',
		riskLevel: 'none',
		defaultBillingMode: 'protocol',
		policySummary:
			'Open local JSON-RPC protocol between the editor and hub. Uses no cloud account of its own; all delegated tasks inherit target harness ToS guardrails.',
		officialAccessRule: 'Local stdio transport (`--acp`) with human approval for writes.',
		prohibitedPatterns: [],
		safeAlternatives: ['Standard safe editor integration with Agent Hub'],
		guardrails: PROTOCOL_DEFAULT_GUARDRAILS,
	},
	mcp: {
		harness: 'mcp',
		name: 'MCP Transport',
		vendor: 'Model Context Protocol',
		riskLevel: 'none',
		defaultBillingMode: 'protocol',
		policySummary: 'Open protocol for tools and memory; subject to target agent ToS.',
		officialAccessRule: 'Streamable HTTP `/mcp` or local `--mcp` stdio.',
		prohibitedPatterns: [],
		safeAlternatives: [],
		guardrails: PROTOCOL_DEFAULT_GUARDRAILS,
	},
	a2a: {
		harness: 'a2a',
		name: 'A2A Transport',
		vendor: 'Agent2Agent Protocol',
		riskLevel: 'none',
		defaultBillingMode: 'protocol',
		policySummary: 'Open task-delegation protocol; subject to target agent ToS.',
		officialAccessRule: 'HTTP + SSE `/a2a` with Bearer authentication.',
		prohibitedPatterns: [],
		safeAlternatives: [],
		guardrails: PROTOCOL_DEFAULT_GUARDRAILS,
	},
	ui: {
		harness: 'ui',
		name: 'Web UI',
		vendor: 'Local Agent Hub',
		riskLevel: 'none',
		defaultBillingMode: 'protocol',
		policySummary: 'Local control interface; subject to target agent ToS.',
		officialAccessRule: 'Local SolidJS interface.',
		prohibitedPatterns: [],
		safeAlternatives: [],
		guardrails: PROTOCOL_DEFAULT_GUARDRAILS,
	},
};

export function getHarnessTosPolicy(harness: HarnessId): HarnessTosPolicy {
	return HARNESS_TOS_POLICIES[harness];
}

export function hasConfiguredApiKey(
	harness: HarnessId,
	agentCfg?: Pick<ExecutorBackendConfig, 'env'>,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	const policy = HARNESS_TOS_POLICIES[harness];
	for (const keyName of policy.guardrails.apiKeyEnvVars) {
		const val = agentCfg?.env?.[keyName] ?? env[keyName];
		if (typeof val === 'string' && val.trim().length > 0) {
			return true;
		}
	}
	return false;
}

export function detectHarnessBillingMode(
	harness: HarnessId,
	agentCfg?: Pick<ExecutorBackendConfig, 'type' | 'env'>,
	env: NodeJS.ProcessEnv = process.env,
): 'api-key' | 'subscription' | 'free-tier' | 'local' {
	if (
		harness === 'local-llm'
		|| harness === 'hub-simulator'
		|| agentCfg?.type === 'simulator'
		|| agentCfg?.type === 'local-llm'
	) {
		return 'local';
	}
	if (harness === 'openrouter' || agentCfg?.type === 'openrouter') {
		return 'free-tier';
	}
	if (hasConfiguredApiKey(harness, agentCfg, env)) {
		return 'api-key';
	}
	return 'subscription';
}

const ANTIGRAVITY_FORBIDDEN_ENV_RE =
	/(?:^|_)(?:oauth_token|google_oauth|antigravity_oauth|antigravity_proxy|token_proxy|raw_proxy)(?:$|_)/i;
const ANTIGRAVITY_FORBIDDEN_ARG_RE =
	/^--(?:oauth-token|token-proxy|raw-proxy|proxy-mode|dangerously-skip-permissions)(?:=|$)/i;

/**
 * Verifies that an Antigravity agent invokes the unmodified official `agy` binary
 * (per Google Antigravity Additional Terms Clause 6).
 */
export function isOfficialAntigravityBinary(cmd?: string): boolean {
	if (!cmd) return false;
	const trimmed = cmd.trim();
	if (!trimmed) return false;
	const base = trimmed.split(/[/\\]/).pop()?.toLowerCase() ?? '';
	return base === 'agy' || base === 'agy.exe';
}

/**
 * Detects Clause 6 violations on an Antigravity agent configuration:
 * non-official binary, raw model proxy repurposing, or OAuth token extraction/shims.
 */
export function detectAntigravityClause6Violation(
	cfg: Pick<ExecutorBackendConfig, 'type' | 'cmd' | 'args' | 'readOnlyArgs' | 'writeArgs' | 'env'>,
): { message: string; remediation: string } | null {
	if (cfg.type !== 'cli') {
		return {
			message:
				'Google Antigravity (Clause 6) requires invoking the unmodified official agy CLI binary — non-CLI raw model proxy usage is prohibited.',
			remediation:
				'Set type: "cli" and cmd: "agy" in config/agents.json (or use the official Gemini API).',
		};
	}

	if (!isOfficialAntigravityBinary(cfg.cmd)) {
		return {
			message: `Google Antigravity (Clause 6) permits only the unmodified official "agy" binary (found cmd="${cfg.cmd ?? ''}") — unofficial wrappers and shims are prohibited.`,
			remediation:
				'Change cmd to the official "agy" binary (or its full path ending in /agy) in config/agents.json.',
		};
	}

	const badEnvKeys = Object.keys(cfg.env ?? {}).filter((k) => ANTIGRAVITY_FORBIDDEN_ENV_RE.test(k));
	if (badEnvKeys.length > 0) {
		return {
			message: `Antigravity configuration contains forbidden OAuth/proxy env vars (${badEnvKeys.join(', ')}) — Clause 6 prohibits OAuth token extraction and raw model proxies.`,
			remediation:
				'Remove custom OAuth/proxy env vars and leave authentication exclusively to the official agy binary.',
		};
	}

	const badArgs = [cfg.args, cfg.readOnlyArgs, cfg.writeArgs]
		.flatMap((args) => args ?? [])
		.filter((arg) => ANTIGRAVITY_FORBIDDEN_ARG_RE.test(arg));
	if (badArgs.length > 0) {
		return {
			message: `Antigravity configuration contains disallowed arguments (${badArgs.join(', ')}) violating Clause 6.`,
			remediation:
				'Use only officially supported flags (e.g. agy -p "{prompt}" --output-format text).',
		};
	}

	return null;
}

/**
 * Detects whether Antigravity CLI args pass `--agent` (custom agent mode),
 * which consumes ~4x rolling 5-hour and weekly quota since agy v1.5.17+.
 */
export function hasAntigravityCustomAgentFlag(args?: string[]): boolean {
	if (!args?.length) return false;
	return args.some((arg) => arg === '--agent' || arg.startsWith('--agent='));
}

/**
 * Pure runtime ToS compliance guard evaluated before any agent invocation.
 *
 * Supports two explicit coordination modes:
 * - `'cross-harness-official-cli'` (default): allows user-initiated multi-harness coordination
 *   (`race`, `council-member`, `dag-node`, `shadow-benchmark`) across distinct official CLI
 *   binaries while strictly enforcing max 1 concurrent call per vendor harness (serialized via
 *   per-harness FIFO queue), human-paced intervals, nested CLAUDECODE protection, and blocking
 *   unattended background `cron` / `git-hook` automation on consumer subscriptions without API keys.
 * - `'strict-api-only'`: enterprise zero-risk mode that blocks consumer subscriptions from all
 *   multi-harness parallel origins (`race`, `council-member`, `dag-node`, `shadow-benchmark`)
 *   unless a pay-as-you-go API key is configured.
 */
export function evaluateAgentTosGuard(
	agentId: string,
	cfg: ExecutorBackendConfig,
	ctx: {
		origin?: ExecutionOrigin;
		mode?: TosCoordinationMode;
		env?: NodeJS.ProcessEnv;
		activeConcurrency?: number;
		msSinceLastCall?: number | null;
		/** True when HarnessQueueManager serializes concurrency & pacing instead of hard-rejecting. */
		managedByHarnessQueue?: boolean;
	} = {},
): TosGuardEvaluation {
	const env = ctx.env ?? process.env;
	const origin: ExecutionOrigin = ctx.origin ?? 'interactive';
	const mode: TosCoordinationMode = ctx.mode ?? DEFAULT_TOS_COORDINATION_MODE;
	const policy = HARNESS_TOS_POLICIES[cfg.harness];
	const billingDetected = detectHarnessBillingMode(cfg.harness, cfg, env);
	const g = policy.guardrails;

	// Local offline & simulator layers are completely free of external cloud ToS risk
	if (billingDetected === 'local') {
		return { allowed: true, billingDetected };
	}

	// Google Antigravity updated Clause 6: strictly enforce unmodified official `agy` CLI binary
	// and prohibit raw model proxy / OAuth token shim configurations in all modes.
	if (cfg.harness === 'antigravity') {
		const clause6Violation = detectAntigravityClause6Violation(cfg);
		if (clause6Violation) {
			return {
				allowed: false,
				code: 'unofficial_binary_or_proxy_prohibited',
				billingDetected,
				reason: `ToS guard (Antigravity Clause 6): ${clause6Violation.message}`,
				recommendation: clause6Violation.remediation,
			};
		}
	}

	// Claude Code specific: never bypass nested CLAUDECODE session guard on subscription
	if (cfg.harness === 'claude-code' && billingDetected === 'subscription' && env.CLAUDECODE) {
		return {
			allowed: false,
			code: 'nested_claude_session',
			billingDetected,
			reason: `ToS guard blocks recursive execution of "${agentId}" inside an active CLAUDECODE session without ANTHROPIC_API_KEY.`,
			recommendation: 'Use another harness in the fallback chain or set ANTHROPIC_API_KEY.',
		};
	}

	// When running with an official pay-as-you-go API key (e.g. ANTHROPIC_API_KEY, GEMINI_API_KEY,
	// OPENCODE_API_KEY, Pi BYOK), automation restrictions for consumer subscriptions are lifted,
	// while concurrency/pacing & force-bypass safety still apply.
	const isApiKeyBacked = billingDetected === 'api-key';

	// Unattended background triggers (cron & git-hook) remain strictly blocked on consumer
	// subscriptions in ALL modes unless a pay-as-you-go API key is configured.
	if (origin === 'cron' && !g.allowUnattendedCron && !isApiKeyBacked) {
		return {
			allowed: false,
			code: 'unattended_cron_prohibited',
			billingDetected,
			reason: `ToS guard: unattended cron must not invoke "${agentId}" (${policy.name}) on a consumer subscription — risk of account suspension.`,
			recommendation: policy.safeAlternatives[1] ?? policy.safeAlternatives[0],
		};
	}

	if (origin === 'git-hook' && !g.allowGitHookTrigger && !isApiKeyBacked) {
		return {
			allowed: false,
			code: 'git_hook_prohibited',
			billingDetected,
			reason: `ToS guard: automated git-hook must not invoke "${agentId}" (${policy.name}) without an API key — switching to safe fallback.`,
			recommendation: policy.safeAlternatives[1] ?? policy.safeAlternatives[0],
		};
	}

	// In 'strict-api-only' mode, block consumer subscriptions from all multi-harness parallel origins.
	// In 'cross-harness-official-cli' mode, user-initiated cross-harness coordination via official CLI
	// binaries is allowed, guarded by per-vendor FIFO serialization (max 1 concurrent call / harness).
	if (mode === 'strict-api-only') {
		if (origin === 'race' && !g.allowParallelRace && !isApiKeyBacked) {
			return {
				allowed: false,
				code: 'parallel_race_prohibited',
				billingDetected,
				reason: `ToS guard (strict-api-only): speculative hedged race is prohibited for "${agentId}" (${policy.name}) on a subscription.`,
				recommendation:
					'Switch ToS mode to "cross-harness-official-cli" or configure an official API key.',
			};
		}

		if (origin === 'council-member' && !g.allowCouncilFanout && !isApiKeyBacked) {
			return {
				allowed: false,
				code: 'council_fanout_prohibited',
				billingDetected,
				reason: `ToS guard (strict-api-only): parallel review panel fan-out is prohibited for "${agentId}" (${policy.name}) without an API key.`,
				recommendation:
					'Switch ToS mode to "cross-harness-official-cli" or configure an official API key.',
			};
		}

		if (origin === 'dag-node' && !g.allowCouncilFanout && !isApiKeyBacked) {
			return {
				allowed: false,
				code: 'dag_fanout_prohibited',
				billingDetected,
				reason: `ToS guard (strict-api-only): parallel DAG wave is prohibited for "${agentId}" (${policy.name}) on a consumer subscription without an API key.`,
				recommendation:
					'Switch ToS mode to "cross-harness-official-cli" or configure an official API key.',
			};
		}

		if (origin === 'shadow-benchmark' && !g.allowShadowBenchmark && !isApiKeyBacked) {
			return {
				allowed: false,
				code: 'shadow_benchmark_prohibited',
				billingDetected,
				reason: `ToS guard (strict-api-only): parallel Shadow A/B benchmark is prohibited for "${agentId}" (${policy.name}) on a consumer subscription.`,
				recommendation:
					'Switch ToS mode to "cross-harness-official-cli" or use local-llm / an API key.',
			};
		}
	}

	// When NOT serialized by HarnessQueueManager (e.g. direct pure guard checks), enforce
	// hard concurrency and pacing thresholds directly.
	if (!ctx.managedByHarnessQueue) {
		const effectiveMaxConcurrency = isApiKeyBacked
			? Math.max(g.maxConcurrentCalls, 2)
			: g.maxConcurrentCalls;
		if ((ctx.activeConcurrency ?? 0) >= effectiveMaxConcurrency) {
			return {
				allowed: false,
				code: 'concurrency_limit',
				billingDetected,
				reason: `ToS guard: concurrency limit (${effectiveMaxConcurrency}) reached for "${agentId}" (${policy.name}) — requires FIFO queuing or fallback.`,
				recommendation:
					'Enqueue the request into the per-harness FIFO queue or use another available harness.',
			};
		}

		if (
			g.minIntervalMs > 0
			&& typeof ctx.msSinceLastCall === 'number'
			&& ctx.msSinceLastCall >= 0
			&& ctx.msSinceLastCall < g.minIntervalMs
		) {
			const waitMs = g.minIntervalMs - ctx.msSinceLastCall;
			return {
				allowed: false,
				code: 'min_interval_pacing',
				billingDetected,
				reason: `ToS guard: pacing guard for "${agentId}" requires at least ${g.minIntervalMs}ms spacing (${waitMs}ms remaining).`,
				recommendation:
					'The per-harness FIFO queue enforces spacing automatically without failing the task.',
			};
		}
	}

	return { allowed: true, billingDetected };
}

const TOS_OR_AUTH_LOCKOUT_RE =
	/\b(401|403|permission[_\s-]?denied|unauthorized|forbidden|account\s+(?:suspended|banned|disabled|terminated|locked)|terms\s+of\s+service|only\s+authorized\s+for\s+use\s+with\s+claude\s+code|excessive\s+automated|platform\s+abuse|policy\s+violation)\b/i;

const GATEWAY_QUOTA_EXHAUSTED_RE =
	/\b(402|free-models-per-day|free-models-per-min|user_model_rate_limited|daily\s+limit\s+exceeded|insufficient\s+credits|payment\s+required)\b/i;

const RATE_LIMIT_RE =
	/\b(429|rate[_\s-]?limit|too\s+many\s+requests|quota|exhausted|credit|overloaded|capacity|resource_exhausted|502|503|504)\b/i;

// Permanent per-key limits ($0.00 of $0.00, "does not reset") never recover on a
// timer — retrying every 30m just re-trips. Must be checked before the 401/403
// ToS branch, which would otherwise mislabel them as account lockouts.
const PERMANENT_KEY_LIMIT_RE =
	/\bkey\s+limit\s+exceeded\b|\bapi[-\s]?key\s+limit\b[^.]*\bdoes\s+not\s+reset\b/i;

// Subscription-plan quotas (Claude weekly limit, OpenCode Go monthly limit) reset
// on a known horizon, not in seconds — a generic 60–300s breaker cooldown just
// hammers the provider until the real reset time.
const SUBSCRIPTION_QUOTA_RE =
	/\b(weekly\s+limit|monthly\s+limit|usage\s+limit\s+reached|hit\s+your\s+\w+\s+limit|resets?\s+in\s+\d+\s*[dhm]\b|resets?\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)\b)/i;

// Local filesystem / daemon-wiring failures (sandbox EPERM on a log file, warm
// daemon demanding a password, unreachable loopback server) are infra/config
// errors — not account ToS suspensions, however the vendor phrases them.
const FS_OR_DAEMON_INFRA_RE =
	/(EPERM|operation not permitted|PermissionDenied\s*:\s*FileSystem|FileSystem\.(?:open|mkdir|write)|could not reach server at https?:\/\/|requires a password|OPENCODE_PASSWORD|Was there a typo in the url or port)/i;

/**
 * Parses subscription-quota reset hints ("resets in 5d 16h", "resets 1am",
 * "reset in 2h 30m") into a cooldown, clamped to [60s, 7d]. Returns null when
 * the text carries no parseable reset horizon.
 */
export function parseQuotaResetMs(text: string): number | null {
	const rel =
		/resets?\s+in\s+(?:(\d+)\s*d(?:ays?)?\s*)?(?:(\d+)\s*h(?:ours?)?\s*)?(?:(\d+)\s*m(?:in(?:utes?)?)?)?/i.exec(
			text,
		);
	if (rel && (rel[1] || rel[2] || rel[3])) {
		const ms =
			Number(rel[1] ?? 0) * 86_400_000
			+ Number(rel[2] ?? 0) * 3_600_000
			+ Number(rel[3] ?? 0) * 60_000;
		return Math.min(Math.max(ms, 60_000), 7 * 86_400_000);
	}
	const abs = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i.exec(text);
	if (abs) {
		let hour = Number(abs[1]);
		const minute = Number(abs[2] ?? 0);
		const meridiem = abs[3]?.toLowerCase();
		if (meridiem === 'pm' && hour < 12) hour += 12;
		if (meridiem === 'am' && hour === 12) hour = 0;
		if (hour > 23 || minute > 59) return null;
		const now = Date.now();
		const next = new Date(now);
		next.setHours(hour, minute, 0, 0);
		if (next.getTime() <= now) next.setDate(next.getDate() + 1);
		return Math.min(Math.max(next.getTime() - now, 60_000), 7 * 86_400_000);
	}
	return null;
}

/**
 * Classifies HTTP/CLI provider errors so ToS/auth rejections and exhausted free-tier gateways
 * immediately trip protective lockouts instead of hammering retries and risking an account ban.
 */
export function classifyProviderError(
	harness: HarnessId,
	statusCode: number | null,
	rawErrorText: string,
): ProviderErrorClassification {
	const text = rawErrorText || '';

	if (PERMANENT_KEY_LIMIT_RE.test(text)) {
		return {
			category: 'gateway_quota_exhausted',
			abortRemainingChain: true,
			immediateTrip: true,
			recommendedCooldownMs: 86_400_000,
			reason: `Permanent API key limit exhausted for ${harness} — the key limit does not reset on a timer; raise the key limit or rotate the key, then clear the breaker.`,
		};
	}

	if (SUBSCRIPTION_QUOTA_RE.test(text)) {
		return {
			category: 'gateway_quota_exhausted',
			abortRemainingChain: true,
			immediateTrip: true,
			recommendedCooldownMs: parseQuotaResetMs(text) ?? 3_600_000,
			reason: `Subscription quota exhausted for ${harness} — backing off until the plan reset horizon instead of retrying on the generic breaker cooldown.`,
		};
	}

	if (FS_OR_DAEMON_INFRA_RE.test(text)) {
		return {
			category: 'transient',
			abortRemainingChain: false,
			immediateTrip: true,
			recommendedCooldownMs: 300_000,
			reason: `Local filesystem / daemon configuration failure for ${harness} (sandbox write, loopback server, or missing daemon password) — not a provider account lockout.`,
		};
	}

	if (statusCode === 401 || statusCode === 403 || TOS_OR_AUTH_LOCKOUT_RE.test(text)) {
		const antigravityNote =
			harness === 'antigravity'
				? ' Per updated Clause 6, any suspension affects only Antigravity/Gemini CLI access (not the broader Google account — Gmail/Drive/Photos); verify permissions at myaccount.google.com/permissions before appealing.'
				: '';
		return {
			category: 'tos_or_auth_lockout',
			abortRemainingChain: true,
			immediateTrip: true,
			recommendedCooldownMs: 1_800_000, // 30 min protective lockout
			reason: `Protective ToS/Auth lockout for ${harness} (HTTP ${statusCode ?? 'CLI'}): halting retries for 30m.${antigravityNote}`,
		};
	}

	if (statusCode === 402 || GATEWAY_QUOTA_EXHAUSTED_RE.test(text)) {
		return {
			category: 'gateway_quota_exhausted',
			abortRemainingChain: true,
			immediateTrip: true,
			recommendedCooldownMs: 900_000, // 15 min cooldown
			reason: `Global quota / credits exhausted for ${harness} — aborting fallback chain without burning further failing calls.`,
		};
	}

	if (
		statusCode === 429
		|| (statusCode !== null && statusCode >= 500)
		|| RATE_LIMIT_RE.test(text)
	) {
		return {
			category: 'rate_limit',
			abortRemainingChain: false,
			immediateTrip: true,
			recommendedCooldownMs: 180_000, // 3 min default unless Retry-After specifies more
			reason: `Rate-limit / temporary overload for ${harness}.`,
		};
	}

	return {
		category: 'transient',
		abortRemainingChain: false,
		immediateTrip: false,
		recommendedCooldownMs: 60_000,
		reason: 'Transient invocation error.',
	};
}

function clampRetryMs(ms: number): number {
	return Math.min(Math.max(Math.round(ms), 5_000), 3_600_000);
}

/**
 * Parses Retry-After (seconds or HTTP-date) or X-RateLimit-Reset headers into milliseconds,
 * clamped to [5s, 60m] for safe circuit-breaker backoff.
 */
export function parseRetryAfterMs(
	headers: Headers | Record<string, string | undefined>,
): number | null {
	const get = (name: string): string | null => {
		if (headers instanceof Headers) return headers.get(name);
		const target = name.toLowerCase();
		for (const [k, v] of Object.entries(headers)) {
			if (k.toLowerCase() === target && typeof v === 'string') return v;
		}
		return null;
	};

	const retryAfter = get('retry-after')?.trim();
	if (retryAfter) {
		const seconds = Number(retryAfter);
		if (Number.isFinite(seconds) && seconds > 0) {
			return clampRetryMs(seconds * 1000);
		}
		const parsedDate = Date.parse(retryAfter);
		if (Number.isFinite(parsedDate)) {
			const diff = parsedDate - Date.now();
			if (diff > 0) return clampRetryMs(diff);
		}
	}

	const resetRaw = get('x-ratelimit-reset')?.trim();
	if (resetRaw) {
		const resetNum = Number(resetRaw);
		if (Number.isFinite(resetNum) && resetNum > 0) {
			// Handle both epoch milliseconds (>= 1e12) and epoch seconds
			const resetMs = resetNum >= 1_000_000_000_000 ? resetNum : resetNum * 1000;
			const diff = resetMs - Date.now();
			if (diff > 0) return clampRetryMs(diff);
		}
	}

	return null;
}

/**
 * Audits the entire HubConfig (agents + roles + runtime env) against every harness's ToS rules
 * under the active coordination mode (`cross-harness-official-cli` or `strict-api-only`).
 */
export function auditHubConfigTosCompliance(
	cfg: HubConfig,
	env: NodeJS.ProcessEnv = process.env,
	modeOverride?: TosCoordinationMode,
): HubTosAuditReport {
	const coordinationMode: TosCoordinationMode =
		modeOverride ?? cfg.defaults.tosCoordinationMode ?? DEFAULT_TOS_COORDINATION_MODE;
	const allFindings: TosAuditFinding[] = [];
	const rows: HarnessTosAuditRow[] = [];

	for (const harnessId of TOS_AUDIT_HARNESS_ORDER) {
		const policy = HARNESS_TOS_POLICIES[harnessId];
		const harnessAgents = Object.entries(cfg.backends).filter(([, a]) => a.harness === harnessId);
		const configuredAgentIds = harnessAgents.map(([id]) => id);
		const harnessFindings: TosAuditFinding[] = [];

		const firstAgent = harnessAgents[0]?.[1];
		const billingDetected: HarnessTosAuditRow['billingDetected'] =
			policy.defaultBillingMode === 'protocol'
				? 'protocol'
				: detectHarnessBillingMode(harnessId, firstAgent, env);

		for (const [agentId, aCfg] of harnessAgents) {
			// 1. Claude Code: check CLAUDECODE unsetEnv bypass
			if (harnessId === 'claude-code' && aCfg.unsetEnv?.includes('CLAUDECODE')) {
				harnessFindings.push({
					severity: 'fail',
					scope: `agent:${agentId}`,
					harness: harnessId,
					message:
						'Configuration unsets CLAUDECODE (unsetEnv), bypassing Anthropic built-in recursive execution guard.',
					remediation: 'Remove "CLAUDECODE" from unsetEnv in config/agents.json.',
				});
			}

			// 1b. Google Antigravity (Updated Clause 6): unmodified official `agy` binary only,
			// no raw model proxy / OAuth shim, and advisory warning on `--agent` 4x quota multiplier.
			if (harnessId === 'antigravity') {
				const clause6Violation = detectAntigravityClause6Violation(aCfg);
				if (clause6Violation) {
					harnessFindings.push({
						severity: 'fail',
						scope: `agent:${agentId}`,
						harness: harnessId,
						message: clause6Violation.message,
						remediation: clause6Violation.remediation,
					});
				}
				if (hasAntigravityCustomAgentFlag(aCfg.args)) {
					harnessFindings.push({
						severity: 'warn',
						scope: `agent:${agentId}`,
						harness: harnessId,
						message:
							'Antigravity configuration passes --agent, which consumes roughly 4x more quota (both 5h and weekly) than the default agent since agy v1.5.17+.',
						remediation:
							'For efficient quota usage, move project instructions into AGENTS.md / SKILL.md and invoke the default agent (agy -p) without --agent.',
					});
				}
			}

			// 2. OpenCode warm daemon must bind explicitly to 127.0.0.1
			if (harnessId === 'opencode' && aCfg.warm) {
				const args = aCfg.warm.args ?? [];
				const hasLoopbackBind = args.includes('127.0.0.1') || args.includes('localhost');
				if (!hasLoopbackBind) {
					harnessFindings.push({
						severity: 'fail',
						scope: `agent:${agentId}`,
						harness: harnessId,
						message:
							'Warm daemon `opencode serve` lacks an explicit bind to 127.0.0.1 — risking unintended network exposure of a personal Go subscription.',
						remediation: 'Add "--hostname", "127.0.0.1" to warm.args in config/agents.json.',
					});
				}
			}

			// 3. OpenRouter free tier must have explicit quota cap
			if (harnessId === 'openrouter' && !aCfg.quota) {
				harnessFindings.push({
					severity: 'fail',
					scope: `agent:${agentId}`,
					harness: harnessId,
					message:
						'OpenRouter :free agent has no local quota cap (maxCalls/windowMinutes) configured to protect the 50 RPD / 20 RPM limit.',
					remediation:
						'Configure quota (e.g. maxCalls: 45, windowMinutes: 1440) in config/agents.json.',
				});
			}

			// 4. Role strategy checks (mode-aware)
			const isSubscription = detectHarnessBillingMode(harnessId, aCfg, env) === 'subscription';
			for (const [roleName, roleCfg] of Object.entries(cfg.roleProfiles)) {
				if (coordinationMode === 'strict-api-only') {
					if (
						roleCfg.strategy === 'race'
						&& roleCfg.backends?.includes(agentId)
						&& !policy.guardrails.allowParallelRace
						&& isSubscription
					) {
						harnessFindings.push({
							severity: 'fail',
							scope: `role:${roleName}`,
							harness: harnessId,
							message: `Agent "${agentId}" (subscription ${policy.name}) is in role "${roleName}" with race strategy (prohibited in strict-api-only mode).`,
							remediation: `Switch to "cross-harness-official-cli" mode, remove "${agentId}" from role "${roleName}", or configure an API key.`,
						});
					}

					if (
						roleCfg.strategy === 'council'
						&& roleCfg.members?.includes(agentId)
						&& !policy.guardrails.allowCouncilFanout
						&& isSubscription
					) {
						harnessFindings.push({
							severity: 'fail',
							scope: `role:${roleName}`,
							harness: harnessId,
							message: `Agent "${agentId}" (subscription ${policy.name}) is in parallel members of role "${roleName}" (prohibited in strict-api-only mode).`,
							remediation: `Switch to "cross-harness-official-cli" mode, move "${agentId}" to fallback, or configure an API key.`,
						});
					}
				} else if (isSubscription) {
					// In 'cross-harness-official-cli' mode, distinct official harnesses in race/council are
					// allowed, but zero-delay race on subscriptions emits an advisory warning.
					if (
						roleCfg.strategy === 'race'
						&& roleCfg.backends?.includes(agentId)
						&& (roleCfg.hedgeDelayMs ?? 4500) <= 0
					) {
						harnessFindings.push({
							severity: 'warn',
							scope: `role:${roleName}`,
							harness: harnessId,
							message: `Role "${roleName}" (race) has hedgeDelayMs=0 with subscription "${agentId}" — both harnesses always start simultaneously.`,
							remediation:
								'Set hedgeDelayMs >= 3000 ms so the secondary harness only starts when the primary lags.',
						});
					}
				}
			}

			// 5. Advisory warning when Pi Agent has no BYOK API key detected in env
			if (harnessId === 'pi' && isSubscription) {
				harnessFindings.push({
					severity: 'warn',
					scope: `agent:${agentId}`,
					harness: harnessId,
					message:
						'No BYOK API key detected in environment for Pi Agent — unattended cron and git hooks remain blocked for safety (FIFO queue enforces max 1 concurrent run).',
					remediation:
						'To use Pi in unattended cron, configure an official API key (e.g. ANTHROPIC_API_KEY, OPENAI_API_KEY, or OPENROUTER_API_KEY).',
				});
			}
		}

		// 6. In ALL modes: block duplicate same-vendor subscription fan-out inside a single role
		//    (e.g. two Claude subscription aliases in the same council.members or race role).
		for (const [roleName, roleCfg] of Object.entries(cfg.roleProfiles)) {
			const targetList =
				roleCfg.strategy === 'council'
					? (roleCfg.members ?? [])
					: roleCfg.strategy === 'race'
						? (roleCfg.backends ?? [])
						: [];
			const sameVendorSubs = targetList.filter((id) => {
				const aCfg = cfg.backends[id];
				return (
					aCfg?.harness === harnessId
					&& detectHarnessBillingMode(harnessId, aCfg, env) === 'subscription'
				);
			});
			if (sameVendorSubs.length > 1) {
				harnessFindings.push({
					severity: 'fail',
					scope: `role:${roleName}`,
					harness: harnessId,
					message: `Role "${roleName}" (${roleCfg.strategy}) contains ${sameVendorSubs.length} agents on the same ${policy.name} subscription (${sameVendorSubs.join(', ')}) — concurrent fan-out to the same vendor is prohibited.`,
					remediation: `Keep at most 1 agent for harness "${harnessId}" in role "${roleName}" and assign other slots to distinct official harnesses.`,
				});
			}
		}

		// If no warnings/failures were found, emit explicit pass confirmation
		if (harnessFindings.length === 0) {
			harnessFindings.push({
				severity: 'pass',
				scope: `harness:${harnessId}`,
				harness: harnessId,
				message:
					policy.riskLevel === 'none'
						? 'Local / open protocol with zero cloud account ban risk.'
						: harnessId === 'antigravity' && coordinationMode === 'cross-harness-official-cli'
							? 'Compliant with updated Clause 6: unmodified official agy -p via supported interfaces (subagent/ACP/MCP) guarded by FIFO queue, 5h quota window, and isolated 30m lockout on 403.'
							: coordinationMode === 'cross-harness-official-cli'
								? 'Official CLI binary protected by per-vendor FIFO queue (max 1 concurrent call + human-paced spacing); unattended cron blocked without API key.'
								: 'Strict strict-api-only mode: configuration and runtime guardrails require an API key for all parallel and automated modes.',
			});
		}

		const hasFail = harnessFindings.some((f) => f.severity === 'fail');
		const hasWarn = harnessFindings.some((f) => f.severity === 'warn');
		const status: HarnessTosAuditRow['status'] = hasFail
			? 'violation'
			: hasWarn
				? 'warning'
				: 'compliant';

		allFindings.push(...harnessFindings);
		rows.push({
			harness: harnessId,
			name: policy.name,
			vendor: policy.vendor,
			riskLevel: policy.riskLevel,
			billingDetected,
			configuredAgents: configuredAgentIds,
			status,
			guardrails: policy.guardrails,
			officialAccessRule: policy.officialAccessRule,
			prohibitedPatterns: policy.prohibitedPatterns,
			safeAlternatives: policy.safeAlternatives,
			findings: harnessFindings,
		});
	}

	const compliant = rows.filter((r) => r.status === 'compliant').length;
	const warning = rows.filter((r) => r.status === 'warning').length;
	const violation = rows.filter((r) => r.status === 'violation').length;

	return {
		auditedAt: new Date().toISOString(),
		coordinationMode,
		overallStatus: violation > 0 ? 'violation' : warning > 0 ? 'warning' : 'compliant',
		summary: { compliant, warning, violation },
		harnesses: rows,
		findings: allFindings,
	};
}
