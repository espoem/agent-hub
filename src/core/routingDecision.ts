import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import {
	buildBackendCliArgs,
	newSessionId,
	resolveDirectBackendCandidate,
} from './dispatchPlanner';
import { computeLocalEmbedding, cosineSimilarity } from './policies';
import type {
	DomainLabel,
	DomainSource,
	HubConfig,
	ModelTier,
	OrchestrationPattern,
	RoutingDecisionInfo,
} from './types';

const execFileAsync = promisify(execFile);

export const DOMAIN_LABELS: readonly DomainLabel[] = [
	'security',
	'ui',
	'data-migration',
	'backend-api',
	'research-docs',
	'testing',
];

export function isDomainLabel(value: unknown): value is DomainLabel {
	return typeof value === 'string' && (DOMAIN_LABELS as readonly string[]).includes(value);
}

const TIER_RANK: Record<ModelTier, number> = { cheap: 0, standard: 1, capable: 2 };

const DOMAIN_EXEMPLARS: Record<DomainLabel, string> = {
	security:
		'authentication authorization csrf xss injection password session token encryption credential vulnerability audit permission login overeni prihlaseni heslo sifrovani zranitelnost bezpecnost pristupova prava',
	ui: 'user interface layout design visual typography color spacing component button page screen rozhrani vzhled stranky komponenta tlacitko obrazovka navigace',
	'data-migration':
		'database migration schema table column index foreign key sql migrate seed zaznam migrace databaze tabulka schema sloupec',
	'backend-api':
		'api endpoint http server request response rest graphql backend service route handler rozhrani sluzba server endpoint',
	'research-docs':
		'documentation research prior art investigate comparison summary guide docs vyzkum studie srovnani shrnuti dokumentace navod',
	testing:
		'testing unit test regression verify coverage fixture assertion failing test testovani overeni kontroly regrese pokryti',
};

export interface LocalDomainClassification {
	label: DomainLabel | null;
	confidence: number | null;
	topScore: number;
	margin: number;
}

export function classifyDomainLocal(text: string): LocalDomainClassification {
	const vec = computeLocalEmbedding(text);
	let topLabel: DomainLabel | null = null;
	let topScore = -1;
	let secondScore = -1;
	for (const label of DOMAIN_LABELS) {
		const score = cosineSimilarity(vec, computeLocalEmbedding(DOMAIN_EXEMPLARS[label]));
		if (score > topScore) {
			secondScore = topScore;
			topScore = score;
			topLabel = label;
		} else if (score > secondScore) {
			secondScore = score;
		}
	}
	const margin = topScore - Math.max(0, secondScore);
	const label = topLabel !== null && topScore >= 0.15 && margin >= 0.03 ? topLabel : null;
	return { label, confidence: label ? topScore : null, topScore, margin };
}

const DOMAIN_TIER_FLOORS: Partial<Record<DomainLabel, Partial<Record<string, ModelTier>>>> = {
	security: {
		implementer: 'capable',
		architect: 'capable',
		reviewer: 'capable',
		challenger: 'capable',
		planner: 'capable',
		advisor: 'capable',
		integrator: 'capable',
		orchestrator: 'capable',
		verifier: 'standard',
		designer: 'standard',
	},
	'data-migration': {
		implementer: 'capable',
		architect: 'capable',
		reviewer: 'capable',
		integrator: 'capable',
		verifier: 'standard',
	},
	ui: { designer: 'standard', implementer: 'standard', architect: 'capable' },
	'backend-api': {
		architect: 'capable',
		planner: 'capable',
		implementer: 'standard',
		verifier: 'standard',
	},
	testing: { verifier: 'standard', implementer: 'standard' },
};

export function domainTierFloor(
	domain: DomainLabel | null,
	role: string | undefined,
): ModelTier | null {
	if (!domain || !role) return null;
	return DOMAIN_TIER_FLOORS[domain]?.[role] ?? null;
}

const DOMAIN_HIGH_RISK_TRIGGERS: Partial<Record<DomainLabel, string[]>> = {
	security: ['security_sensitive'],
	'data-migration': ['migration'],
};

export interface RoutingResolutionInput {
	prompt: string;
	role?: string;
	roleTier?: ModelTier | null;
	tier?: ModelTier;
	domain?: DomainLabel;
	modelDomain?: { label: DomainLabel; confidence: number | null } | null;
	pattern?: OrchestrationPattern;
	taskType?: string;
	evalCmd?: string;
	nodes?: Array<{ owns?: string[]; isolate?: boolean; role?: string }>;
	owns?: string[];
	targetFiles?: string[];
	highRiskTriggers?: string[];
	isolate?: boolean;
}

const REVIEW_ROLES = new Set(['reviewer', 'challenger', 'verifier', 'juror']);

export function resolveRoutingDecision(input: RoutingResolutionInput): RoutingDecisionInfo {
	const reasons: string[] = [];

	let domain: DomainLabel | null = null;
	let domainSource: DomainSource = 'default';
	let domainConfidence: number | null = null;
	if (input.domain) {
		domain = input.domain;
		domainSource = 'caller';
		reasons.push('domain from caller label');
	} else if (input.modelDomain) {
		domain = input.modelDomain.label;
		domainSource = 'model-classifier';
		domainConfidence = input.modelDomain.confidence;
		reasons.push('domain from model classifier branch');
	} else {
		const localText = [input.prompt, ...(input.targetFiles ?? [])].join('\n');
		const local = classifyDomainLocal(localText);
		if (local.label) {
			domain = local.label;
			domainSource = 'local-classifier';
			domainConfidence = local.confidence;
			reasons.push(`domain from local classifier (score ${local.topScore.toFixed(3)})`);
		} else {
			reasons.push('domain unresolved, role defaults apply');
		}
	}

	const floor = domainTierFloor(domain, input.role);
	let tier: ModelTier | null = input.roleTier ?? null;
	if (input.tier) {
		tier = input.tier;
		reasons.push(`tier from caller override (${input.tier})`);
	} else if (floor && (tier === null || TIER_RANK[floor] > TIER_RANK[tier])) {
		tier = floor;
		reasons.push(`tier raised to domain floor ${floor} for role ${input.role}`);
	}

	const highRiskTriggers = [
		...new Set([
			...(input.highRiskTriggers ?? []),
			...(domain ? (DOMAIN_HIGH_RISK_TRIGGERS[domain] ?? []) : []),
		]),
	];

	let pattern: OrchestrationPattern;
	if (input.taskType === 'sequential_plan') {
		pattern = 'single';
		reasons.push('sequential_plan anti-parallelism stop rule');
	} else if (input.pattern) {
		pattern = input.pattern;
		reasons.push(`pattern from caller (${input.pattern})`);
	} else if (input.evalCmd) {
		pattern = 'best-of-n';
		reasons.push('deterministic eval command present');
	} else if (input.nodes && input.nodes.length >= 2) {
		pattern = 'lanes';
		reasons.push(`${input.nodes.length} DAG nodes supplied`);
	} else if (input.nodes && input.nodes.length === 1) {
		pattern = 'builder-verifier';
		reasons.push('single DAG node supplied');
	} else if ((input.owns?.length ?? 0) >= 2 && input.isolate) {
		pattern = 'lanes';
		reasons.push('multiple owned lanes with isolation');
	} else if (highRiskTriggers.length > 0 && input.role && REVIEW_ROLES.has(input.role)) {
		pattern = 'team-review';
		reasons.push('high-risk triggers on a review role');
	} else if (input.isolate) {
		pattern = 'builder-verifier';
		reasons.push('isolated write dispatch');
	} else {
		pattern = 'single';
		reasons.push('no fan-out signals, single dispatch');
	}

	return { domain, domainSource, domainConfidence, pattern, tier, highRiskTriggers, reasons };
}

export type DomainClassifierFn = (prompt: string) => Promise<string | null>;

export interface ModelClassifierBranchOptions {
	timeoutMs?: number;
	cacheTtlMs?: number;
	cooldownMs?: number;
	failureThreshold?: number;
	cacheMaxEntries?: number;
	now?: () => number;
}

export class ModelClassifierBranch {
	readonly #fn: DomainClassifierFn;
	readonly #timeoutMs: number;
	readonly #cacheTtlMs: number;
	readonly #cooldownMs: number;
	readonly #failureThreshold: number;
	readonly #cacheMaxEntries: number;
	readonly #now: () => number;
	readonly #cache = new Map<string, { label: DomainLabel; expiresAt: number }>();
	#consecutiveFailures = 0;
	#openUntil = 0;

	constructor(fn: DomainClassifierFn, options: ModelClassifierBranchOptions = {}) {
		this.#fn = fn;
		this.#timeoutMs = options.timeoutMs ?? 2500;
		this.#cacheTtlMs = options.cacheTtlMs ?? 15 * 60_000;
		this.#cooldownMs = options.cooldownMs ?? 60_000;
		this.#failureThreshold = options.failureThreshold ?? 3;
		this.#cacheMaxEntries = options.cacheMaxEntries ?? 256;
		this.#now = options.now ?? Date.now;
	}

	get breakerOpen(): boolean {
		return this.#now() < this.#openUntil;
	}

	get consecutiveFailures(): number {
		return this.#consecutiveFailures;
	}

	async classify(prompt: string): Promise<{ label: DomainLabel; confidence: null } | null> {
		const now = this.#now();
		const key = createHash('sha256').update(prompt).digest('hex');
		const cached = this.#cache.get(key);
		if (cached && cached.expiresAt > now) return { label: cached.label, confidence: null };
		if (cached) this.#cache.delete(key);
		if (now < this.#openUntil) return null;

		let timer: NodeJS.Timeout | undefined;
		try {
			const raw = await Promise.race([
				this.#fn(prompt),
				new Promise<never>((_resolve, reject) => {
					timer = setTimeout(
						() => reject(new Error(`domain classifier timed out after ${this.#timeoutMs}ms`)),
						this.#timeoutMs,
					);
				}),
			]);
			const label =
				typeof raw === 'string'
					? raw
							.trim()
							.toLowerCase()
							.split(/[\s,;]+/)[0]
					: null;
			if (!isDomainLabel(label)) {
				throw new Error(`domain classifier returned out-of-set label "${String(raw)}"`);
			}
			this.#consecutiveFailures = 0;
			this.#openUntil = 0;
			if (this.#cache.size >= this.#cacheMaxEntries) {
				const oldest = this.#cache.keys().next().value;
				if (oldest) this.#cache.delete(oldest);
			}
			this.#cache.set(key, { label, expiresAt: now + this.#cacheTtlMs });
			return { label, confidence: null };
		} catch {
			this.#consecutiveFailures += 1;
			if (this.#consecutiveFailures >= this.#failureThreshold) {
				this.#openUntil = this.#now() + this.#cooldownMs;
			}
			return null;
		} finally {
			if (timer) clearTimeout(timer);
		}
	}
}

const CLASSIFY_PROMPT_PREFIX =
	'Classify the following task into exactly one label from [security, ui, data-migration, backend-api, research-docs, testing]. '
	+ 'Reply with only the label, nothing else.\nTask: ';

/**
 * Builds a model classifier over an existing CLI backend. The caller controls the
 * 2.5s budget through ModelClassifierBranch; CLI spawn overhead may exceed it, in
 * which case the branch fails open to deterministic defaults.
 */
export function createCliDomainClassifier(
	cfgDoc: HubConfig,
	backendId: string,
	model?: string,
): DomainClassifierFn {
	const backend = cfgDoc.backends[backendId];
	if (!backend?.cmd) {
		throw new Error(`Domain classifier backend "${backendId}" has no CLI command configured.`);
	}
	return async (prompt: string): Promise<string | null> => {
		const runCli = async (args: string[]) => {
			const running = execFileAsync(backend.cmd as string, args, {
				timeout: 2500,
				maxBuffer: 64 * 1024,
				windowsHide: true,
				env: { ...process.env, ...backend.env, ...backend.readOnlyEnv },
			});
			running.child.stdin?.end();
			return (await running).stdout;
		};
		const candidate = resolveDirectBackendCandidate(cfgDoc, backendId, 'dispatcher', 'low');
		if (!candidate) return null;
		const args = buildBackendCliArgs({
			backendId,
			cfg: backend,
			prompt: `${CLASSIFY_PROMPT_PREFIX}${prompt.slice(0, 2000)}`,
			candidate: { ...candidate, model: model ?? candidate.model },
			session: { id: await newSessionId(backend, runCli), start: 'new' },
			readOnly: true,
			canNest: false,
		});
		const stdout = await runCli(args);
		const first = String(stdout ?? '')
			.split('\n')
			.map((line) => line.trim().toLowerCase())
			.find((line) => isDomainLabel(line));
		return first ?? null;
	};
}
