import picomatch from 'picomatch';
import { z } from 'zod';
import { countUnifiedDiffLines, isWritingRole, normalizeRelPath } from './laneCheck';
import type {
	AdaptiveAgentScore,
	HighRiskEvaluation,
	HighRiskTriggerId,
	HighRiskTriggerMatch,
	HubConfig,
	QuotaCheck,
	RoleProfileConfig,
	RoutingPolicyDecision,
	RoutingPolicyRule,
	SandboxNetworkPolicy,
} from './types';

// --- Routing Policy DSL ---

export const SandboxNetworkPolicySchema = z.object({
	mode: z.enum(['deny-all', 'localhost-only', 'allowlist', 'unrestricted']),
	allowedHosts: z
		.array(
			z
				.string()
				.trim()
				.regex(/^[a-z0-9.-]+$/i, 'Allowed hosts may only contain valid hostnames.'),
		)
		.max(20)
		.optional(),
	/**
	 * false = strict mode: even the dispatched harness's own inference endpoints
	 * are denied. Only usable with local or simulator backends.
	 */
	allowInferenceEgress: z.boolean().optional(),
});

export const RoutingPolicyRuleSchema = z.object({
	id: z.string().trim().min(2).max(64).optional(),
	name: z.string().trim().min(2).max(120),
	enabled: z.boolean().default(true),
	priority: z.number().int().min(1).max(1000).default(100),
	fileGlobs: z.array(z.string().trim().min(1).max(160)).max(20).default([]),
	promptPattern: z.string().max(160).optional(),
	targetRole: z.string().min(1).max(64).optional(),
	isolate: z.boolean().optional(),
	requireApproval: z.boolean().optional(),
	runGate: z.boolean().optional(),
	sandbox: z
		.enum(['auto', 'srt', 'microsandbox', 'docker', 'podman', 'seatbelt', 'bwrap', 'none'])
		.optional(),
	networkPolicy: SandboxNetworkPolicySchema.optional(),
	reason: z.string().trim().min(2).max(240),
});

export const DEFAULT_ROUTING_POLICIES: Omit<RoutingPolicyRule, 'updatedAt'>[] = [
	{
		id: 'policy-auth-security',
		name: 'Sensitive security and auth files',
		enabled: true,
		priority: 10,
		fileGlobs: ['**/auth/**', '**/security/**', '**/*secret*', '**/*token*'],
		promptPattern: '(auth|oauth|token|secret|security|sandbox)',
		targetRole: 'implementer',
		isolate: true,
		requireApproval: true,
		runGate: true,
		sandbox: 'auto',
		networkPolicy: { mode: 'localhost-only' },
		reason:
			'Changes to authentication and security files require isolated writes, sandboxing, Test & Lint gate verification, independent review, and patch approval.',
	},
	{
		id: 'policy-core-code',
		name: 'Core system (src/core/**)',
		enabled: true,
		priority: 30,
		fileGlobs: ['src/core/**', 'src/transports/**', 'server.ts'],
		targetRole: 'implementer',
		isolate: true,
		requireApproval: true,
		runGate: true,
		sandbox: 'auto',
		networkPolicy: { mode: 'localhost-only' },
		reason: 'Core changes run in an isolated git worktree with a mandatory lint/test gate.',
	},
	{
		id: 'policy-readonly-docs',
		name: 'Read-only exploration and documentation',
		enabled: true,
		priority: 50,
		fileGlobs: ['**/*.md', 'docs/**'],
		promptPattern: '(summarize|map|explain|find|audit|overview)',
		targetRole: 'scout',
		isolate: false,
		requireApproval: false,
		runGate: false,
		sandbox: 'auto',
		networkPolicy: { mode: 'deny-all' },
		reason:
			'Read-only queries are routed to the fast scout role with deny-all sandbox network (only the dispatched harness’s own inference endpoints are allowed through).',
	},
];

const READ_ONLY_ROLES = new Set([
	'dispatcher',
	'scout',
	'researcher',
	'visual',
	'juror',
	'verifier',
	'reviewer',
	'challenger',
	'advisor',
]);

export function defaultNetworkPolicyForRole(
	role: string,
	roleCfg?: Pick<RoleProfileConfig, 'readOnly'>,
): SandboxNetworkPolicy {
	if (roleCfg?.readOnly || READ_ONLY_ROLES.has(role)) return { mode: 'deny-all' };
	if (role === 'implementer' || role === 'integrator') return { mode: 'localhost-only' };
	return { mode: 'allowlist', allowedHosts: ['localhost', '127.0.0.1', 'registry.npmjs.org'] };
}

function safeRegexTest(pattern: string | undefined, text: string): boolean {
	if (!pattern?.trim()) return false;
	try {
		return new RegExp(pattern, 'i').test(text);
	} catch {
		return false;
	}
}

export function extractFileHintsFromPrompt(prompt: string): string[] {
	const matches = prompt.match(
		/(?:^|[\s(`"'])([a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+\.[a-zA-Z0-9]+)(?=$|[\s)`"',.:;])/g,
	);
	if (!matches) return [];
	return [...new Set(matches.map((m) => m.trim().replace(/^[(`"']+/, '')))];
}

const KNOWN_EXPLICIT_TRIGGERS = new Set<HighRiskTriggerId>([
	'security_sensitive',
	'public_contract',
	'migration',
	'architectural',
	'broad_scope',
	'unresolved_disagreement',
	'diff_lines_exceeded',
	'modified_files_exceeded',
	'ui_cli_behavior_change',
]);

const SECURITY_PATH_MATCHERS = [
	'**/auth/**',
	'**/security/**',
	'**/security*',
	'**/*secret*',
	'**/*token*',
	'**/sandbox*',
	'**/nestingLease*',
].map((p) => picomatch(p, { dot: true }));

const PUBLIC_CONTRACT_MATCHERS = [
	'src/core/types.ts',
	'**/api/**',
	'**/openapi*',
	'**/schema*.json',
	'src/transports/**',
].map((p) => picomatch(p, { dot: true }));

const MIGRATION_PATH_MATCHERS = ['**/migrations/**', '**/*.sql'].map((p) =>
	picomatch(p, { dot: true }),
);

const ARCHITECTURAL_PATH_MATCHERS = [
	'docs/adr/**',
	'src/core/orchestrationConfig.ts',
	'config/agents.json',
].map((p) => picomatch(p, { dot: true }));

const UI_CLI_PATH_MATCHERS = ['src/ui/**', 'src/mcp-app/**', 'cli.ts', 'server.ts'].map((p) =>
	picomatch(p, { dot: true }),
);

function anyPathMatches(files: string[], matchers: Array<(p: string) => boolean>): string[] {
	return files.filter((f) => matchers.some((m) => m(f)));
}

/**
 * Deterministic pre-dispatch and post-diff `high_risk_triggers` evaluator.
 * Uses only explicit trigger tags, changed/target file paths, unresolved disagreement flags,
 * and concrete diff size thresholds (never auto-escalating on advisory prompt words alone).
 */
export function evaluateHighRiskTriggers(input: {
	phase: 'pre_dispatch' | 'post_diff';
	explicitTriggers?: string[];
	changedFiles?: string[];
	targetFiles?: string[];
	diffText?: string;
	unresolvedDisagreement?: boolean;
}): HighRiskEvaluation {
	const files = [...new Set([...(input.changedFiles ?? []), ...(input.targetFiles ?? [])])]
		.map((f) => normalizeRelPath(f.replace(/^[MADRCU?!]{1,2}\s+/, '')))
		.filter(Boolean);
	const diffLines = countUnifiedDiffLines(input.diffText ?? '');
	const matches: HighRiskTriggerMatch[] = [];
	const seen = new Set<HighRiskTriggerId>();

	const addMatch = (
		id: HighRiskTriggerId,
		source: HighRiskTriggerMatch['source'],
		detail: string,
	) => {
		if (seen.has(id)) return;
		seen.add(id);
		matches.push({ id, source, detail });
	};

	for (const rawTrig of input.explicitTriggers ?? []) {
		const trimmed = rawTrig.trim() as HighRiskTriggerId;
		if (KNOWN_EXPLICIT_TRIGGERS.has(trimmed)) {
			addMatch(trimmed, 'explicit', `Explicit trigger "${trimmed}"`);
		}
	}

	const secHits = anyPathMatches(files, SECURITY_PATH_MATCHERS);
	if (secHits.length > 0) {
		addMatch('security_sensitive', 'path', `Security/auth paths: ${secHits.join(', ')}`);
	}

	const contractHits = anyPathMatches(files, PUBLIC_CONTRACT_MATCHERS);
	if (contractHits.length > 0) {
		addMatch('public_contract', 'path', `Public contract paths: ${contractHits.join(', ')}`);
	}

	const migHits = anyPathMatches(files, MIGRATION_PATH_MATCHERS);
	const diffHasMigration =
		Boolean(input.diffText)
		&& /#migrate|PRAGMA\s+user_version|CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS|ALTER\s+TABLE/i.test(
			input.diffText ?? '',
		);
	if (migHits.length > 0 || diffHasMigration) {
		addMatch(
			'migration',
			migHits.length > 0 ? 'path' : 'diff_threshold',
			migHits.length > 0
				? `Migration paths: ${migHits.join(', ')}`
				: 'Schema migration diff detected',
		);
	}

	const archHits = anyPathMatches(files, ARCHITECTURAL_PATH_MATCHERS);
	if (archHits.length > 0) {
		addMatch('architectural', 'path', `Architectural paths: ${archHits.join(', ')}`);
	}

	const uiCliHits = anyPathMatches(files, UI_CLI_PATH_MATCHERS);
	if (uiCliHits.length > 0) {
		addMatch('ui_cli_behavior_change', 'path', `UI/CLI behavior paths: ${uiCliHits.join(', ')}`);
	}

	if (input.unresolvedDisagreement) {
		addMatch(
			'unresolved_disagreement',
			'review',
			'Unresolved disagreement across reviewers/jurors',
		);
	}

	if (files.length > 5) {
		addMatch('broad_scope', 'diff_threshold', `Modified file count (${files.length}) exceeds 5`);
		addMatch(
			'modified_files_exceeded',
			'diff_threshold',
			`Modified file count (${files.length}) > 5`,
		);
	}

	if (diffLines > 300) {
		addMatch('diff_lines_exceeded', 'diff_threshold', `Changed lines (${diffLines}) exceed 300`);
	}

	const triggered = matches.length > 0;
	return {
		triggered,
		triggers: matches,
		diffLines,
		fileCount: files.length,
		recommendedPattern: triggered ? 'team_of_reviewers' : 'none',
	};
}

export function evaluateRoutingPolicy(
	rules: RoutingPolicyRule[],
	cfg: HubConfig,
	input: {
		requestedRole?: string;
		prompt: string;
		targetFiles?: string[];
		explicitIsolate?: boolean;
		explicitRequireApproval?: boolean;
		explicitRunGate?: boolean;
		explicitSandbox?: RoutingPolicyRule['sandbox'];
		explicitNetworkPolicy?: SandboxNetworkPolicy;
	},
): RoutingPolicyDecision {
	const baseRole = input.requestedRole || cfg.defaults.defaultRole;
	const roleCfg = cfg.roleProfiles[baseRole];
	const candidateFiles = [
		...(input.targetFiles ?? []),
		...extractFileHintsFromPrompt(input.prompt),
	];

	const ordered = rules.filter((r) => r.enabled).toSorted((a, b) => a.priority - b.priority);

	let matched: RoutingPolicyRule | null = null;
	for (const rule of ordered) {
		const fileMatch =
			rule.fileGlobs.length > 0
			&& candidateFiles.some((filePath) =>
				rule.fileGlobs.some((glob) => picomatch.isMatch(filePath, glob, { dot: true })),
			);
		const promptMatch = safeRegexTest(rule.promptPattern, input.prompt);
		if (fileMatch || promptMatch) {
			matched = rule;
			break;
		}
	}

	const effectiveRole =
		input.requestedRole
		|| (matched?.targetRole && cfg.roleProfiles[matched.targetRole]
			? matched.targetRole
			: baseRole);
	const effectiveRoleCfg = cfg.roleProfiles[effectiveRole] ?? roleCfg;
	const isReadOnlyRole = Boolean(effectiveRoleCfg?.readOnly || READ_ONLY_ROLES.has(effectiveRole));

	// A rule matched by a word in the prompt may tighten what a writing role needs, never loosen it.
	const writes = isWritingRole(effectiveRoleCfg);
	const isolate =
		input.explicitIsolate
		?? (writes || (!isReadOnlyRole && Boolean(matched?.isolate ?? effectiveRoleCfg?.isolate)));
	const requireApproval =
		input.explicitRequireApproval
		?? (!isReadOnlyRole
			&& (matched?.requireApproval === true
				|| Boolean(effectiveRoleCfg?.requireApproval ?? writes)));
	const runGate = Boolean(
		input.explicitRunGate
		?? (isReadOnlyRole
			? false
			: writes && matched?.runGate === false
				? undefined
				: matched?.runGate)
		?? (isolate && (cfg.defaults.autoGateOnIsolate ?? true)),
	);
	const sandbox = input.explicitSandbox ?? matched?.sandbox ?? cfg.defaults.sandbox;
	const networkPolicy =
		input.explicitNetworkPolicy
		?? matched?.networkPolicy
		?? defaultNetworkPolicyForRole(effectiveRole, effectiveRoleCfg);

	const reasons: string[] = [];
	if (matched) {
		reasons.push(`Rule "${matched.name}": ${matched.reason}`);
	} else {
		reasons.push(`Default policy for role "${effectiveRole}" (network: ${networkPolicy.mode}).`);
	}

	const preRisk = evaluateHighRiskTriggers({
		phase: 'pre_dispatch',
		targetFiles: candidateFiles,
	});

	return {
		matchedRuleId: matched?.id ?? null,
		matchedRuleName: matched?.name ?? null,
		effectiveRole,
		isolate,
		requireApproval,
		runGate,
		sandbox,
		networkPolicy,
		reasons,
		...(preRisk.triggered ? { highRiskTriggers: preRisk.triggers.map((t) => t.id) } : {}),
	};
}

// --- Adaptive Fallback Ordering (EWMA Success + TTFT + Remaining Quota) ---

export interface TelemetrySample {
	agentId: string;
	status: string;
	ttftMs: number | null;
	durationMs: number;
	createdAt: number;
}

const EWMA_HALF_LIFE_MS = 20 * 60_000;

export function rankAgentsAdaptive(
	agentIds: string[],
	samples: TelemetrySample[],
	quotaMap: Map<string, QuotaCheck>,
	nowMs: number = Date.now(),
): { ordered: string[]; scores: AdaptiveAgentScore[] } {
	const cutoff = nowMs - 60 * 60_000;
	const scores: AdaptiveAgentScore[] = agentIds.map((agentId) => {
		const pinnedLast = agentId === 'local-simulator';
		const agentSamples = samples.filter((s) => s.agentId === agentId && s.createdAt >= cutoff);

		// Prior: optimistic neutral 0.85 so unused healthy agents remain eligible
		let weightSum = 1.0;
		let okWeightSum = 0.85;
		const ttfts: number[] = [];

		for (const sample of agentSamples) {
			const ageMs = Math.max(0, nowMs - sample.createdAt);
			const weight = 0.5 ** (ageMs / EWMA_HALF_LIFE_MS);
			weightSum += weight;
			if (sample.status === 'ok') {
				okWeightSum += weight;
				if (typeof sample.ttftMs === 'number' && sample.ttftMs >= 0) {
					ttfts.push(sample.ttftMs);
				}
			}
		}

		const ewmaSuccessRate = Math.round((okWeightSum / weightSum) * 1000) / 1000;

		let medianTtftMs: number | null = null;
		if (ttfts.length > 0) {
			const sortedTtfts = ttfts.toSorted((a, b) => a - b);
			const mid = Math.floor(sortedTtfts.length / 2);
			medianTtftMs =
				sortedTtfts.length % 2 === 0
					? Math.round((sortedTtfts[mid - 1] + sortedTtfts[mid]) / 2)
					: sortedTtfts[mid];
		}

		// Fast TTFT (<=200ms) -> ~1.0, slow TTFT (>=5000ms) -> ~0.15
		const ttftScore =
			medianTtftMs === null ? 0.72 : Math.max(0.1, Math.min(1, 1 / (1 + medianTtftMs / 1500)));

		const quota = quotaMap.get(agentId);
		const quotaRemainingRatio =
			!quota || quota.max <= 0 ? 1 : Math.max(0, Math.min(1, (quota.max - quota.used) / quota.max));

		const composite = pinnedLast
			? 0.01
			: Math.round((ewmaSuccessRate * 0.55 + ttftScore * 0.25 + quotaRemainingRatio * 0.2) * 1000)
				/ 1000;

		return {
			agentId,
			score: composite,
			ewmaSuccessRate,
			medianTtftMs,
			quotaRemainingRatio: Math.round(quotaRemainingRatio * 1000) / 1000,
			sampleCount: agentSamples.length,
			pinnedLast,
		};
	});

	const idxMap = new Map(agentIds.map((id, i) => [id, i]));
	const sortedScores = scores.toSorted((a, b) => {
		if (a.pinnedLast && !b.pinnedLast) return 1;
		if (!a.pinnedLast && b.pinnedLast) return -1;
		if (Math.abs(b.score - a.score) > 0.005) return b.score - a.score;
		return (idxMap.get(a.agentId) ?? 0) - (idxMap.get(b.agentId) ?? 0);
	});

	return {
		ordered: sortedScores.map((s) => s.agentId),
		scores: sortedScores,
	};
}

// --- Deterministic Local Embedding Vectors for Hybrid FTS5 + Cosine Search ---

const EMBEDDING_DIM = 96;
const MAX_EMBEDDING_INPUT_CHARS = 16_384;
const MAX_HASH_TOKEN_CHARS = 256;

function fnv1a32(str: string): number {
	let hash = 0x811c9dc5;
	const len = Math.min(str.length, MAX_HASH_TOKEN_CHARS);
	for (let i = 0; i < len; i++) {
		hash ^= str.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return hash >>> 0;
}

function normalizeTextForVector(text: string): string {
	return text
		.toLowerCase()
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.replace(/[^a-z0-9\s_-]+/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
}

export function computeLocalEmbedding(text: string): number[] {
	const vec = new Float64Array(EMBEDDING_DIM);
	if (typeof text !== 'string') return Array.from(vec);
	const norm = normalizeTextForVector(text.slice(0, MAX_EMBEDDING_INPUT_CHARS));
	if (!norm) return Array.from(vec);

	const tokens = norm.split(' ').filter((t) => t.length >= 2);
	for (const tok of tokens) {
		// Whole token feature (weight 2.0)
		const hTok = fnv1a32(`w:${tok}`);
		const signTok = (hTok & 1) === 0 ? 1 : -1;
		vec[hTok % EMBEDDING_DIM] += signTok * 2.0;

		// Character trigrams for morphological & Czech inflection tolerance (weight 1.0)
		const padded = `^${tok}$`;
		for (let i = 0; i <= padded.length - 3; i++) {
			const tri = padded.slice(i, i + 3);
			const h = fnv1a32(`g:${tri}`);
			const sign = (h & 1) === 0 ? 1 : -1;
			vec[h % EMBEDDING_DIM] += sign;
		}
	}

	let mag = 0;
	for (let i = 0; i < EMBEDDING_DIM; i++) mag += vec[i] * vec[i];
	const inv = mag > 0 ? 1 / Math.sqrt(mag) : 0;
	return Array.from(vec, (v) => Math.round(v * inv * 10_000) / 10_000);
}

export function cosineSimilarity(a: number[], b: number[]): number {
	if (a.length === 0 || a.length !== b.length) return 0;
	let dot = 0;
	for (let i = 0; i < a.length; i++) {
		dot += a[i] * b[i];
	}
	return Math.max(0, Math.min(1, Math.round(dot * 10_000) / 10_000));
}
