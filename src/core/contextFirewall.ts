import type { RunStatus } from './execution/submit';
import { randomInt } from 'node:crypto';
import { z } from 'zod';
import { ExecutionRouteSchema } from './orchestrationConfig';
import { redactSecrets } from './security';
import type {
	CompactResultEnvelope,
	ContextEnvelope,
	ContextMode,
	DagRunRecord,
	EnvelopeVerificationSummary,
	EscalationPayload,
	EscalationReason,
	ExecutionResult,
	ExecutionRoute,
	RootTaskEnvelope,
	TaskRecord,
} from './types';

export const CONTEXT_ENVELOPE_SCHEMA_VERSION = 1;
export const ROOT_ENVELOPE_SCHEMA_VERSION = 1;

/**
 * Fail-closed firewall error thrown when forbidden author provenance leaks into a restricted
 * context envelope or when blind evaluation invariants (candidate count, rubric) are violated.
 */
export class ContextFirewallViolationError extends Error {
	readonly mode: ContextMode;
	readonly leaks: string[];

	constructor(mode: ContextMode, leaks: string[], message?: string) {
		super(
			message
				?? `Context firewall violation for mode "${mode}": ${leaks.join('; ') || 'invalid isolation'}.`,
		);
		this.name = 'ContextFirewallViolationError';
		this.mode = mode;
		this.leaks = leaks;
	}
}

const VerificationEvidenceItemSchema = z.object({
	check: z.string().min(1),
	status: z.enum(['passed', 'failed', 'skipped']),
	exitCode: z.number().int().nullable().default(null),
	summary: z.string().default(''),
});

const SettledDecisionItemSchema = z.object({
	id: z.string().min(1),
	title: z.string().min(1),
	content: z.string().min(1),
	scope: z.string().optional(),
	kind: z.enum(['decision', 'constraint']).optional(),
});

const BlindRubricCriterionSchema = z.object({
	criterion: z.string().min(1),
	weight: z.number().positive().optional(),
	description: z.string().default(''),
});

const BlindCandidateInputSchema = z.object({
	workerRunId: z.string().min(1),
	diffText: z.string().optional(),
	artifactPaths: z.array(z.string()).default([]),
	verificationEvidence: z.array(VerificationEvidenceItemSchema).default([]),
	forbiddenProvenance: z.array(z.string()).optional(),
});

const MinimalHandoffInputSchema = z
	.object({
		contextMode: z.literal('minimal_handoff'),
		goal: z.string().min(1),
		constraints: z.array(z.string()).default([]),
		targetFiles: z.array(z.string()).default([]),
		expectedDeliverable: z.string().optional(),
		cwd: z.string().optional(),
	})
	.passthrough();

const DecisionContextInputSchema = z
	.object({
		contextMode: z.literal('decision_context'),
		goal: z.string().min(1),
		constraints: z.array(z.string()).default([]),
		targetFiles: z.array(z.string()).default([]),
		expectedDeliverable: z.string().optional(),
		cwd: z.string().optional(),
		settledDecisions: z.array(SettledDecisionItemSchema).default([]),
		boundaries: z.array(z.string()).default([]),
		handoffSummary: z.string().optional(),
	})
	.passthrough();

const IndependentReviewInputSchema = z
	.object({
		contextMode: z.literal('independent_review'),
		spec: z.string().min(1),
		diffText: z.string().optional(),
		artifactPaths: z.array(z.string()).default([]),
		verificationEvidence: z.array(VerificationEvidenceItemSchema).default([]),
		forbiddenProvenance: z.array(z.string()).optional(),
	})
	.passthrough();

const BlindEvalInputSchema = z
	.object({
		contextMode: z.literal('blind_eval'),
		spec: z.string().min(1),
		rubric: z.array(BlindRubricCriterionSchema),
		candidates: z.array(BlindCandidateInputSchema),
		forbiddenProvenance: z.array(z.string()).optional(),
	})
	.passthrough();

export const ContextEnvelopeInputSchema = z.discriminatedUnion('contextMode', [
	MinimalHandoffInputSchema,
	DecisionContextInputSchema,
	IndependentReviewInputSchema,
	BlindEvalInputSchema,
]);

export type ContextEnvelopeInput = z.infer<typeof ContextEnvelopeInputSchema>;

/**
 * Removes legacy provenance banners (`[handled by: ...]`, `[fallback log: ...]`) cleanly in O(n) time
 * without polynomial regex backtracking.
 */
export function stripProvenanceBanners(text: string): string {
	const lines = text.split('\n');
	const kept: string[] = [];
	for (const line of lines) {
		const trimmed = line.trim();
		const lower = trimmed.toLowerCase();
		const singleBracket = trimmed.endsWith(']') && trimmed.indexOf(']') === trimmed.length - 1;
		const isHandledBanner =
			singleBracket
			&& (lower.startsWith('[handled by:') || lower.startsWith('[handled by race winner:'));
		const isFallbackBanner = singleBracket && lower.startsWith('[fallback log:');
		if (isHandledBanner || isFallbackBanner) continue;
		kept.push(line);
	}
	return kept
		.join('\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}

const PATCH_HEADER_PREAMBLE_RE =
	/^(?:From [0-9a-f]{7,40}\s|From:\s|Date:\s|Subject:\s|Co-Authored-By:\s|Signed-off-by:\s|Reviewed-by:\s|Acked-by:\s|commit [0-9a-f]{7,40}|Author:\s)/i;

/**
 * Strips git mail/commit headers and trailers from patch preambles outside `@@` diff hunks,
 * while leaving `+`/`-`/` ` hunk body lines strictly untouched so source files naming models survive intact.
 */
export function scrubUnifiedDiffHeaders(diffText: string): {
	scrubbedDiff: string;
	strippedHeadersCount: number;
} {
	if (!diffText.trim()) return { scrubbedDiff: '', strippedHeadersCount: 0 };

	const lines = diffText.split(/\r?\n/);
	const out: string[] = [];
	let seenDiffStart = false;
	let inHunk = false;
	let strippedHeadersCount = 0;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const isDiffBoundary =
			line.startsWith('diff --git ')
			|| line.startsWith('--- a/')
			|| line.startsWith('--- /dev/null')
			|| (line.startsWith('--- ') && i + 1 < lines.length && lines[i + 1]!.startsWith('+++ '));

		if (!seenDiffStart) {
			if (isDiffBoundary) {
				seenDiffStart = true;
				inHunk = false;
				out.push(line);
			} else if (line.trim().length > 0) {
				strippedHeadersCount += 1;
			}
			continue;
		}

		if (line.startsWith('diff --git ')) {
			inHunk = false;
			out.push(line);
			continue;
		}

		if (line.startsWith('@@')) {
			inHunk = true;
			out.push(line);
			continue;
		}

		if (!inHunk) {
			if (
				line.startsWith('index ')
				|| line.startsWith('new file mode')
				|| line.startsWith('deleted file mode')
				|| line.startsWith('similarity index')
				|| line.startsWith('rename from ')
				|| line.startsWith('rename to ')
				|| line.startsWith('--- ')
				|| line.startsWith('+++ ')
			) {
				out.push(line);
				continue;
			}
			if (PATCH_HEADER_PREAMBLE_RE.test(line)) {
				strippedHeadersCount += 1;
				continue;
			}
		}

		out.push(line);
	}

	return {
		scrubbedDiff: out.join('\n').replace(/^\n+/, '').replace(/\n+$/, ''),
		strippedHeadersCount,
	};
}

function escapeRegExp(literal: string): string {
	return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function scanNonDiffSectionsForLeaks(
	mode: ContextMode,
	nonDiffStrings: string[],
	forbiddenTokens: string[] = [],
): void {
	const leaks = new Set<string>();
	const combined = nonDiffStrings.filter(Boolean).join('\n');

	const builtInChecks: Array<{ label: string; pattern: RegExp }> = [
		{ label: 'banner:handled-by', pattern: /\[handled by(?:\s+race winner)?:/i },
		{ label: 'banner:fallback-log', pattern: /\[fallback log:/i },
		{ label: 'trailer:co-authored-by', pattern: /^Co-Authored-By:/im },
		{ label: 'trailer:signed-off-by', pattern: /^Signed-off-by:/im },
		{ label: 'git-header:commit', pattern: /^(?:commit [0-9a-f]{7,40}|Author:)/im },
	];

	for (const chk of builtInChecks) {
		if (chk.pattern.test(combined)) {
			leaks.add(chk.label);
		}
	}

	for (const rawTok of forbiddenTokens) {
		const tok = rawTok.trim();
		if (tok.length < 3) continue;
		const re = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(tok)}(?![A-Za-z0-9])`, 'i');
		if (re.test(combined)) {
			leaks.add(`provenance:${tok}`);
		}
	}

	if (leaks.size > 0) {
		throw new ContextFirewallViolationError(mode, [...leaks]);
	}
}

function collectExtraKeys(raw: Record<string, unknown>, allowlist: ReadonlySet<string>): string[] {
	const stripped: string[] = [];
	for (const key of Object.keys(raw)) {
		if (!allowlist.has(key)) {
			stripped.push(key);
		}
	}
	return stripped;
}

function shuffleWithCryptoRandom<T>(items: readonly T[]): T[] {
	const arr = [...items];
	for (let i = arr.length - 1; i > 0; i--) {
		const j = randomInt(0, i + 1);
		[arr[i], arr[j]] = [arr[j], arr[i]];
	}
	return arr;
}

function buildBlindCandidateLabel(index: number): string {
	const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
	if (index < alphabet.length) return `Candidate-${alphabet[index]}`;
	return `Candidate-${index + 1}`;
}

function renderStructuredPrompt(
	mode: ContextMode,
	payload: Record<string, unknown>,
	diffSections: Array<{ heading: string; diffText: string }> = [],
): string {
	const blocks = [
		`[CONTEXT_ENVELOPE mode=${mode} version=${CONTEXT_ENVELOPE_SCHEMA_VERSION}]`,
		'```json',
		JSON.stringify(payload, null, 2),
		'```',
	];
	for (const sec of diffSections) {
		if (!sec.diffText.trim()) continue;
		blocks.push('', sec.heading, '```diff', sec.diffText, '```');
	}
	return blocks.join('\n');
}

export interface BlindEvalPrepared {
	envelope: ContextEnvelope;
	anonymizationMap: Record<string, string>;
}

/**
 * Builds a strict `blind_eval` ContextEnvelope with `Candidate-A/B/...` randomization
 * via `crypto.randomInt` and returns `anonymizationMap` strictly separate from the envelope.
 */
export function prepareBlindEvalEnvelope(
	input: z.input<typeof BlindEvalInputSchema>,
): BlindEvalPrepared {
	const parsed = BlindEvalInputSchema.parse(input);
	const allowlist = new Set(['contextMode', 'spec', 'rubric', 'candidates', 'forbiddenProvenance']);
	const strippedFields = collectExtraKeys(input as Record<string, unknown>, allowlist);

	const errors: string[] = [];
	if (parsed.candidates.length < 2) {
		errors.push('blind_eval requires at least 2 candidates');
	}
	if (parsed.rubric.length === 0) {
		errors.push('blind_eval requires a non-empty rubric');
	}
	if (errors.length > 0) {
		throw new ContextFirewallViolationError('blind_eval', errors);
	}

	const rawNonDiffStrings: string[] = [
		parsed.spec,
		...parsed.candidates.flatMap((cand) => [
			...cand.artifactPaths,
			...cand.verificationEvidence.flatMap((ev) => [ev.check, ev.summary]),
		]),
		...parsed.rubric.flatMap((r) => [r.criterion, r.description]),
	];
	const preScanForbidden = new Set<string>(parsed.forbiddenProvenance ?? []);
	for (const cand of parsed.candidates) {
		preScanForbidden.add(cand.workerRunId);
		for (const tok of cand.forbiddenProvenance ?? []) {
			preScanForbidden.add(tok);
		}
	}
	scanNonDiffSectionsForLeaks('blind_eval', rawNonDiffStrings, [...preScanForbidden]);

	const specRedacted = redactSecrets(stripProvenanceBanners(parsed.spec));
	let redactionsCount = specRedacted.totalRedacted;

	const shuffled = shuffleWithCryptoRandom(parsed.candidates);
	const anonymizationMap: Record<string, string> = {};
	const diffSections: Array<{ heading: string; diffText: string }> = [];
	const nonDiffStrings: string[] = [specRedacted.redacted];
	const forbiddenTokens = new Set(parsed.forbiddenProvenance ?? []);

	const projectedCandidates = shuffled.map((cand, idx) => {
		const label = buildBlindCandidateLabel(idx);
		anonymizationMap[label] = cand.workerRunId;
		forbiddenTokens.add(cand.workerRunId);
		for (const tok of cand.forbiddenProvenance ?? []) {
			forbiddenTokens.add(tok);
		}

		const scrubbed = scrubUnifiedDiffHeaders(cand.diffText ?? '');
		if (scrubbed.strippedHeadersCount > 0) {
			strippedFields.push(`candidates[${idx}].diffHeaders(${scrubbed.strippedHeadersCount})`);
		}
		const redactedDiff = redactSecrets(scrubbed.scrubbedDiff);
		redactionsCount += redactedDiff.totalRedacted;
		if (redactedDiff.redacted) {
			diffSections.push({ heading: `### ${label} Diff`, diffText: redactedDiff.redacted });
		}

		const verificationEvidence = cand.verificationEvidence.map((ev) => {
			const cleanSummary = redactSecrets(stripProvenanceBanners(ev.summary));
			redactionsCount += cleanSummary.totalRedacted;
			nonDiffStrings.push(ev.check, cleanSummary.redacted);
			return {
				check: ev.check,
				status: ev.status,
				exitCode: ev.exitCode,
				summary: cleanSummary.redacted,
			};
		});

		for (const pathItem of cand.artifactPaths) {
			nonDiffStrings.push(pathItem);
		}

		return {
			label,
			artifactPaths: cand.artifactPaths,
			hasDiff: redactedDiff.redacted.length > 0,
			verificationEvidence,
		};
	});

	const cleanRubric = parsed.rubric.map((r) => {
		const cleanDesc = redactSecrets(stripProvenanceBanners(r.description));
		redactionsCount += cleanDesc.totalRedacted;
		nonDiffStrings.push(r.criterion, cleanDesc.redacted);
		return {
			criterion: r.criterion,
			...(r.weight !== undefined ? { weight: r.weight } : {}),
			description: cleanDesc.redacted,
		};
	});

	scanNonDiffSectionsForLeaks('blind_eval', nonDiffStrings, [...forbiddenTokens]);

	const payload = {
		spec: specRedacted.redacted,
		rubric: cleanRubric,
		candidates: projectedCandidates,
	};
	const renderedPrompt = renderStructuredPrompt('blind_eval', payload, diffSections);

	return {
		envelope: {
			mode: 'blind_eval',
			schemaVersion: CONTEXT_ENVELOPE_SCHEMA_VERSION,
			payload,
			renderedPrompt,
			audit: {
				strippedFields,
				redactionsCount,
				leakCheckPassed: true,
			},
		},
		anonymizationMap,
	};
}

/**
 * Deterministic `context_mode` prompt firewall enforcing strict allowlists per isolation boundary.
 */
export function buildContextEnvelope(
	rawInput: z.input<typeof ContextEnvelopeInputSchema>,
): ContextEnvelope {
	const parsed = ContextEnvelopeInputSchema.parse(rawInput);

	if (parsed.contextMode === 'blind_eval') {
		return prepareBlindEvalEnvelope(parsed).envelope;
	}

	if (parsed.contextMode === 'minimal_handoff') {
		const allowlist = new Set([
			'contextMode',
			'goal',
			'constraints',
			'targetFiles',
			'expectedDeliverable',
			'cwd',
		]);
		const strippedFields = collectExtraKeys(rawInput as Record<string, unknown>, allowlist);
		const goalRes = redactSecrets(stripProvenanceBanners(parsed.goal));
		let redactionsCount = goalRes.totalRedacted;
		const constraints = parsed.constraints.map((c) => {
			const res = redactSecrets(stripProvenanceBanners(c));
			redactionsCount += res.totalRedacted;
			return res.redacted;
		});
		const delivRes = parsed.expectedDeliverable
			? redactSecrets(stripProvenanceBanners(parsed.expectedDeliverable))
			: null;
		if (delivRes) redactionsCount += delivRes.totalRedacted;

		const payload: Record<string, unknown> = {
			goal: goalRes.redacted,
			constraints,
			targetFiles: parsed.targetFiles,
			...(delivRes ? { expectedDeliverable: delivRes.redacted } : {}),
			...(parsed.cwd ? { cwd: parsed.cwd } : {}),
		};
		return {
			mode: 'minimal_handoff',
			schemaVersion: CONTEXT_ENVELOPE_SCHEMA_VERSION,
			payload,
			renderedPrompt: renderStructuredPrompt('minimal_handoff', payload),
			audit: {
				strippedFields,
				redactionsCount,
				leakCheckPassed: true,
			},
		};
	}

	if (parsed.contextMode === 'decision_context') {
		const allowlist = new Set([
			'contextMode',
			'goal',
			'constraints',
			'targetFiles',
			'expectedDeliverable',
			'cwd',
			'settledDecisions',
			'boundaries',
			'handoffSummary',
		]);
		const strippedFields = collectExtraKeys(rawInput as Record<string, unknown>, allowlist);
		const goalRes = redactSecrets(stripProvenanceBanners(parsed.goal));
		let redactionsCount = goalRes.totalRedacted;

		const settledDecisions = parsed.settledDecisions
			.filter((d) => !d.kind || d.kind === 'decision' || d.kind === 'constraint')
			.map((d) => {
				const contentRes = redactSecrets(stripProvenanceBanners(d.content));
				redactionsCount += contentRes.totalRedacted;
				return {
					id: d.id,
					title: d.title,
					content: contentRes.redacted,
					...(d.scope ? { scope: d.scope } : {}),
				};
			});

		const constraints = parsed.constraints.map((c) => {
			const res = redactSecrets(stripProvenanceBanners(c));
			redactionsCount += res.totalRedacted;
			return res.redacted;
		});

		const deliverableRes = parsed.expectedDeliverable
			? redactSecrets(stripProvenanceBanners(parsed.expectedDeliverable))
			: null;
		if (deliverableRes) redactionsCount += deliverableRes.totalRedacted;

		const handoffRes = parsed.handoffSummary
			? redactSecrets(stripProvenanceBanners(parsed.handoffSummary))
			: null;
		if (handoffRes) redactionsCount += handoffRes.totalRedacted;

		const payload: Record<string, unknown> = {
			goal: goalRes.redacted,
			constraints,
			targetFiles: parsed.targetFiles,
			...(deliverableRes ? { expectedDeliverable: deliverableRes.redacted } : {}),
			...(parsed.cwd ? { cwd: parsed.cwd } : {}),
			settledDecisions,
			boundaries: parsed.boundaries,
			...(handoffRes ? { handoffSummary: handoffRes.redacted } : {}),
		};

		return {
			mode: 'decision_context',
			schemaVersion: CONTEXT_ENVELOPE_SCHEMA_VERSION,
			payload,
			renderedPrompt: renderStructuredPrompt('decision_context', payload),
			audit: {
				strippedFields,
				redactionsCount,
				leakCheckPassed: true,
			},
		};
	}

	// independent_review
	const allowlist = new Set([
		'contextMode',
		'spec',
		'diffText',
		'artifactPaths',
		'verificationEvidence',
		'forbiddenProvenance',
	]);
	const rawRecord = rawInput as Record<string, unknown>;
	const strippedFields = collectExtraKeys(rawRecord, allowlist);
	const forbiddenFromInput = new Set<string>(parsed.forbiddenProvenance ?? []);
	for (const forbiddenKey of [
		'authorModel',
		'authorFamily',
		'authorRuntime',
		'authorHarness',
		'handledBy',
	]) {
		if (typeof rawRecord[forbiddenKey] === 'string') {
			forbiddenFromInput.add(rawRecord[forbiddenKey]);
		}
	}

	const rawNonDiffStrings: string[] = [
		parsed.spec,
		...parsed.artifactPaths,
		...parsed.verificationEvidence.flatMap((ev) => [ev.check, ev.summary]),
	];
	scanNonDiffSectionsForLeaks('independent_review', rawNonDiffStrings, [...forbiddenFromInput]);

	const specRes = redactSecrets(stripProvenanceBanners(parsed.spec));
	let redactionsCount = specRes.totalRedacted;

	const scrubbed = scrubUnifiedDiffHeaders(parsed.diffText ?? '');
	if (scrubbed.strippedHeadersCount > 0) {
		strippedFields.push(`diffHeaders(${scrubbed.strippedHeadersCount})`);
	}
	const diffRedacted = redactSecrets(scrubbed.scrubbedDiff);
	redactionsCount += diffRedacted.totalRedacted;

	const nonDiffStrings: string[] = [specRes.redacted, ...parsed.artifactPaths];
	const verificationEvidence = parsed.verificationEvidence.map((ev) => {
		const cleanSummary = redactSecrets(stripProvenanceBanners(ev.summary));
		redactionsCount += cleanSummary.totalRedacted;
		nonDiffStrings.push(ev.check, cleanSummary.redacted);
		return {
			check: ev.check,
			status: ev.status,
			exitCode: ev.exitCode,
			summary: cleanSummary.redacted,
		};
	});

	scanNonDiffSectionsForLeaks('independent_review', nonDiffStrings, [...forbiddenFromInput]);

	const payload: Record<string, unknown> = {
		spec: specRes.redacted,
		artifactPaths: parsed.artifactPaths,
		hasDiff: diffRedacted.redacted.length > 0,
		verificationEvidence,
	};
	const renderedPrompt = renderStructuredPrompt(
		'independent_review',
		payload,
		diffRedacted.redacted
			? [{ heading: '### Diff Under Review', diffText: diffRedacted.redacted }]
			: [],
	);

	return {
		mode: 'independent_review',
		schemaVersion: CONTEXT_ENVELOPE_SCHEMA_VERSION,
		payload,
		renderedPrompt,
		audit: {
			strippedFields,
			redactionsCount,
			leakCheckPassed: true,
		},
	};
}

/**
 * Purely deterministic summary distiller bounded to ~1,200 characters without extra LLM calls.
 */
export function distillSummary(
	rawText: string,
	maxChars = 1200,
): { summary: string; truncated: boolean } {
	let clean = stripProvenanceBanners(rawText);
	clean = clean.replace(/```diff[\s\S]*?```/gi, '[diff omitted — inspect via task_inspect]');
	clean = clean.replace(
		/```(?:bash|sh|zsh|log|console|txt)?\n[\s\S]{400,}?```/gi,
		'[log omitted — inspect via task_inspect]',
	);
	clean = clean.replace(/^---\s*GIT DIFF[^\n]*---\n[\s\S]*$/im, '');
	clean = redactSecrets(clean)
		.redacted.replace(/\n{3,}/g, '\n\n')
		.trim();

	if (!clean) {
		return { summary: 'No text output.', truncated: false };
	}

	const explicitSummary = clean.match(
		/(?:^|\n)(?:#{1,3}\s*(?:Summary|Conclusion)\s*\n+|Summary:\s*)([\s\S]+)/i,
	);
	const preferred = explicitSummary?.[1]?.trim() || clean;

	if (preferred.length <= maxChars) {
		return { summary: preferred, truncated: false };
	}
	return {
		summary: `${preferred.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`,
		truncated: true,
	};
}

export const EscalationReasonSchema = z.enum([
	'patch_approval',
	'high_risk_gate',
	'unresolved_disagreement',
	'budget_tos_hard_stop',
	'no_valid_model_available',
	'read_only_invariance_violation',
	'nesting_denied',
	'lane_ownership_violation',
	'verifier_required',
	'eval_sandbox_unavailable',
]);

export const EnvelopeVerificationSummarySchema = z.object({
	status: z.enum(['passed', 'failed', 'skipped']),
	checks: z.array(
		z.object({
			name: z.string(),
			passed: z.boolean(),
			exitCode: z.number().int().nullable(),
		}),
	),
});

export const EscalationOptionSchema = z.object({
	action: z.string(),
	label: z.string(),
	recommended: z.boolean().optional(),
});

export const CompactResultEnvelopeSchema = z.object({
	kind: z.literal('compact_result'),
	schemaVersion: z.number().int(),
	taskId: z.string(),
	contextId: z.string(),
	dagRunId: z.string().nullable().optional(),
	status: z.enum(['completed', 'failed', 'canceled', 'working']),
	route: ExecutionRouteSchema,
	roleType: z.string().nullable(),
	summary: z.string(),
	truncated: z.boolean(),
	changedFiles: z.array(z.string()),
	verification: EnvelopeVerificationSummarySchema,
	artifactRefs: z.array(z.string()),
});

export const EscalationPayloadSchema = z.object({
	kind: z.literal('escalation'),
	schemaVersion: z.number().int(),
	taskId: z.string(),
	contextId: z.string(),
	dagRunId: z.string().nullable().optional(),
	status: z.enum(['input-required', 'failed']),
	route: ExecutionRouteSchema,
	roleType: z.string().nullable(),
	reason: EscalationReasonSchema,
	summary: z.string(),
	changedFiles: z.array(z.string()),
	options: z.array(EscalationOptionSchema),
	recommendation: z.string(),
	rollbackNote: z.string(),
	conflictSummary: z.string().nullable(),
	gateSummary: z.string().nullable(),
	artifactRefs: z.array(z.string()),
});

/**
 * Flat top-level Zod object schema required by `@modelcontextprotocol/sdk@1.32.2` `outputSchema`
 * (`normalizeObjectSchema` only accepts `ZodRawShape` or top-level `z.object(...)`).
 */
export const RootTaskEnvelopeMcpOutputSchema = z.object({
	kind: z.enum(['compact_result', 'escalation']),
	schemaVersion: z.number().int(),
	taskId: z.string(),
	contextId: z.string(),
	dagRunId: z.string().nullable().optional(),
	status: z.enum(['completed', 'failed', 'canceled', 'input-required', 'working']),
	route: ExecutionRouteSchema,
	roleType: z.string().nullable(),
	summary: z.string(),
	truncated: z.boolean().optional(),
	changedFiles: z.array(z.string()),
	verification: EnvelopeVerificationSummarySchema.optional(),
	artifactRefs: z.array(z.string()),
	reason: EscalationReasonSchema.optional(),
	options: z.array(EscalationOptionSchema).optional(),
	recommendation: z.string().optional(),
	rollbackNote: z.string().optional(),
	conflictSummary: z.string().nullable().optional(),
	gateSummary: z.string().nullable().optional(),
});

function buildVerificationSummary(result: ExecutionResult): EnvelopeVerificationSummary {
	if (!result.gateReport) {
		return { status: 'skipped', checks: [] };
	}
	return {
		status: result.gateReport.passed ? 'passed' : 'failed',
		checks: result.gateReport.checks.map((c) => ({
			name: c.name,
			passed: c.ok,
			exitCode: c.ok ? 0 : 1,
		})),
	};
}

function buildTaskArtifactRefs(task: TaskRecord, result?: ExecutionResult): string[] {
	const refs = new Set<string>([`task_inspect:task:${task.id}`]);
	if (result?.workerRunId) {
		refs.add(`task_inspect:run:${result.workerRunId}`);
	}
	if (task.diffText || task.pending?.diff || result?.diff) {
		refs.add(`task_inspect:diff:${task.id}`);
	}
	for (const p of result?.artifactPaths ?? []) {
		if (p) refs.add(p);
	}
	return [...refs];
}

export function buildCompactResultEnvelope(params: {
	task: TaskRecord;
	result?: ExecutionResult;
	route?: ExecutionRoute;
	roleType?: string | null;
	dagRunId?: string | null;
	rawSummaryText?: string;
}): CompactResultEnvelope {
	const { summary, truncated } = distillSummary(
		params.rawSummaryText ?? params.result?.text ?? params.task.outputText,
	);
	const status: CompactResultEnvelope['status'] =
		params.task.state === 'canceled'
			? 'canceled'
			: params.task.state === 'completed'
				? 'completed'
				: 'failed';

	const changedFiles = params.task.pending?.changedFiles ?? params.result?.changedFiles ?? [];

	return {
		kind: 'compact_result',
		schemaVersion: ROOT_ENVELOPE_SCHEMA_VERSION,
		taskId: params.task.id,
		contextId: params.task.contextId,
		...(params.dagRunId ? { dagRunId: params.dagRunId } : {}),
		status,
		route: params.route ?? 'ephemeral',
		roleType: params.roleType ?? params.task.role ?? null,
		summary,
		truncated,
		changedFiles,
		verification: params.result
			? buildVerificationSummary(params.result)
			: { status: 'skipped', checks: [] },
		artifactRefs: buildTaskArtifactRefs(params.task, params.result),
	};
}

/** For a caller that cannot wait as long as the run does. The work goes on. */
export function buildWorkingEnvelope(
	{ id, taskId, dagRunId, text }: RunStatus & { taskId: string; dagRunId: string | null },
	contextId: string,
): CompactResultEnvelope {
	const later = dagRunId
		? `task_inspect with dag_run_id "${dagRunId}" after its last node`
		: `task_inspect with task_id "${taskId}"`;
	return {
		kind: 'compact_result',
		schemaVersion: ROOT_ENVELOPE_SCHEMA_VERSION,
		taskId,
		contextId,
		...(dagRunId ? { dagRunId } : {}),
		status: 'working',
		route: 'durable',
		roleType: null,
		summary: `The work goes on without this call. Run ${id}: ${text} See its steps with run_trace, and the result with ${later}. Do not start the task again.`,
		truncated: false,
		changedFiles: [],
		verification: { status: 'skipped', checks: [] },
		artifactRefs: [],
	};
}

export function buildEscalationPayload(params: {
	task: TaskRecord;
	result?: ExecutionResult;
	route?: ExecutionRoute;
	roleType?: string | null;
	dagRunId?: string | null;
	reason: EscalationReason;
	conflictsCount?: number;
	recommendation?: string;
	rollbackNote?: string;
}): EscalationPayload {
	const { summary } = distillSummary(params.result?.text ?? params.task.outputText, 900);
	const changedFiles = params.task.pending?.changedFiles ?? params.result?.changedFiles ?? [];
	const gateReport = params.task.pending?.gateReport ?? params.result?.gateReport;
	const conflicts = params.task.pending?.conflicts ?? [];
	const conflictsCount = params.conflictsCount ?? conflicts.length;

	const conflictSummary =
		conflictsCount > 0
			? `${conflictsCount} potential file conflicts across active worktrees.`
			: null;
	const gateSummary = gateReport
		? `${gateReport.passed ? 'PASS' : 'FAIL'} (${gateReport.checks.length} checks)`
		: params.result?.highRiskEvaluation?.triggered
			? `HIGH RISK: ${params.result.highRiskEvaluation.triggers.map((t) => t.id).join(', ')}`
			: null;

	const options =
		params.reason === 'patch_approval'
			? [
					{ action: 'approve', label: 'Approve and apply patch', recommended: true },
					{ action: 'revise', label: 'Request revision in isolated worktree' },
					{ action: 'reject', label: 'Reject patch and clean up worktree' },
				]
			: params.reason === 'high_risk_gate'
				? [
						{
							action: 'approve',
							label: 'Confirm high-risk change after inspecting hunks',
							recommended: Boolean(gateReport?.passed),
						},
						{ action: 'revise', label: 'Return to fix verification gate' },
						{ action: 'reject', label: 'Reject change' },
					]
				: [
						{
							action: 'inspect',
							label: 'Open details via task_inspect or Web UI',
							recommended: true,
						},
						{ action: 'retry', label: 'Retry with adjusted role or limit' },
					];

	const isInputRequired = params.task.state === 'input-required';
	const normalizedStatusAndReason:
		| { status: 'input-required'; reason: 'patch_approval' | 'high_risk_gate' }
		| { status: 'failed'; reason: Exclude<EscalationReason, 'patch_approval'> } = isInputRequired
		? {
				status: 'input-required',
				reason: params.reason === 'high_risk_gate' ? 'high_risk_gate' : 'patch_approval',
			}
		: {
				status: 'failed',
				reason: params.reason === 'patch_approval' ? 'high_risk_gate' : params.reason,
			};

	return {
		kind: 'escalation',
		schemaVersion: ROOT_ENVELOPE_SCHEMA_VERSION,
		taskId: params.task.id,
		contextId: params.task.contextId,
		...(params.dagRunId ? { dagRunId: params.dagRunId } : {}),
		...normalizedStatusAndReason,
		route: params.route ?? 'ephemeral',
		roleType: params.roleType ?? params.task.role ?? null,
		summary,
		changedFiles,
		options,
		recommendation:
			params.recommendation
			?? (params.reason === 'patch_approval'
				? `Inspect the diff via task_inspect(task_id="${params.task.id}", include_diff=true) and confirm with review_patch.`
				: params.reason === 'no_valid_model_available'
					? 'Check available models, quotas, or fallback configuration in config/agents.json.'
					: params.reason === 'read_only_invariance_violation'
						? 'Check dirty files via git status; a read_only role must not modify the working tree.'
						: params.reason === 'unresolved_disagreement'
							? 'The PoLL jury did not reach consensus after 2 rounds; inspect review_rounds via task_inspect.'
							: params.reason === 'lane_ownership_violation'
								? 'Worker modified files outside declared lane ownership (`owns`); inspect the reported paths.'
								: params.reason === 'eval_sandbox_unavailable'
									? 'No OS sandbox is available on this host for safe `--eval` execution.'
									: 'Inspect details via task_inspect and choose the next step.'),
		rollbackNote:
			params.rollbackNote
			?? 'The isolated worktree is kept separate; choosing reject safely cleans it up without touching the working tree.',
		conflictSummary,
		gateSummary,
		artifactRefs: buildTaskArtifactRefs(params.task, params.result),
	};
}

export function buildRootTaskEnvelope(params: {
	task: TaskRecord;
	result?: ExecutionResult;
	route?: ExecutionRoute;
	roleType?: string | null;
	dagRunId?: string | null;
	conflictsCount?: number;
}): RootTaskEnvelope {
	if (params.task.state === 'input-required') {
		const explicitReason = params.result?.escalationReason;
		const gateFailed = params.result?.gateReport && !params.result.gateReport.passed;
		return buildEscalationPayload({
			...params,
			reason: explicitReason ?? (gateFailed ? 'high_risk_gate' : 'patch_approval'),
		});
	}
	const rawText = params.result?.text ?? params.task.outputText;
	if (!params.task.state || params.task.state === 'failed') {
		if (params.result?.escalationReason) {
			return buildEscalationPayload({
				...params,
				reason: params.result.escalationReason,
			});
		}
		if (/ToS|quota|budget|cap/i.test(rawText) && /blocked|exhausted|reached/i.test(rawText)) {
			return buildEscalationPayload({
				...params,
				reason: 'budget_tos_hard_stop',
			});
		}
		if (/no_valid_model_available|no valid model/i.test(rawText)) {
			return buildEscalationPayload({
				...params,
				reason: 'no_valid_model_available',
			});
		}
		if (/read_only_invariance_violation/i.test(rawText)) {
			return buildEscalationPayload({
				...params,
				reason: 'read_only_invariance_violation',
			});
		}
		if (/unresolved_disagreement/i.test(rawText)) {
			return buildEscalationPayload({
				...params,
				reason: 'unresolved_disagreement',
			});
		}
	}
	return buildCompactResultEnvelope(params);
}

/**
 * Builds a structured `RootTaskEnvelope` for a completed or failed DAG execution without inline node transcripts.
 */
export function buildDagRootEnvelope(run: DagRunRecord): RootTaskEnvelope {
	const changedFiles = [...new Set(run.nodeResults.flatMap((n) => n.changedFiles))];
	const failedNodes = run.nodeResults.filter(
		(n) => n.status === 'failed' || n.status === 'rolled-back',
	);
	const { summary, truncated } = distillSummary(run.synthesizedOutput);

	if (run.escalationReason) {
		const isHighRisk = run.escalationReason === 'high_risk_gate';
		const triggersList =
			run.highRiskEvaluation?.triggers.map((t) => t.id).join(', ') || 'unspecified';
		const dagStatusAndReason:
			| { status: 'input-required'; reason: 'patch_approval' | 'high_risk_gate' }
			| { status: 'failed'; reason: Exclude<EscalationReason, 'patch_approval'> } =
			isHighRisk && run.status === 'completed'
				? { status: 'input-required', reason: 'high_risk_gate' }
				: {
						status: 'failed',
						reason:
							run.escalationReason === 'patch_approval' ? 'high_risk_gate' : run.escalationReason,
					};
		return {
			kind: 'escalation',
			schemaVersion: ROOT_ENVELOPE_SCHEMA_VERSION,
			taskId: run.id,
			contextId: run.contextId,
			dagRunId: run.id,
			...dagStatusAndReason,
			route: 'durable',
			roleType: 'orchestrator',
			summary:
				isHighRisk && run.highRiskEvaluation?.triggered
					? `${summary}\n\nHigh-risk triggers: ${triggersList}`
					: summary,
			changedFiles,
			options: isHighRisk
				? [
						{
							action: 'inspect',
							label: 'Inspect review and diff via task_inspect',
							recommended: true,
						},
						{ action: 'approve', label: 'Confirm after independent review inspection' },
					]
				: [
						{ action: 'inspect', label: 'Inspect details via task_inspect', recommended: true },
						{ action: 'retry', label: 'Adjust lane ownership (`owns`) and retry' },
					],
			recommendation:
				run.escalationReason === 'lane_ownership_violation'
					? 'Inspect out-of-scope paths via task_inspect(dag_run_id) and narrow or split lane ownership.'
					: 'Run independent review inspection via task_inspect before integrating.',
			rollbackNote: run.abortOnFailure
				? 'Isolated worktrees were automatically rolled back and cleaned up on failure.'
				: 'Worktrees were preserved for inspection (abortOnFailure=false).',
			conflictSummary: null,
			gateSummary: run.highRiskEvaluation?.triggered ? `HIGH RISK: ${triggersList}` : null,
			artifactRefs: [`task_inspect:dag:${run.id}`],
		};
	}

	const checks = run.nodeResults.map((n) => ({
		name: `${n.nodeId} (${n.role})`,
		passed: n.status === 'completed',
		exitCode: n.status === 'completed' ? 0 : n.status === 'skipped' ? null : 1,
	}));

	return {
		kind: 'compact_result',
		schemaVersion: ROOT_ENVELOPE_SCHEMA_VERSION,
		taskId: run.id,
		contextId: run.contextId,
		dagRunId: run.id,
		status: run.status === 'completed' ? 'completed' : 'failed',
		route: 'durable',
		roleType: 'orchestrator',
		summary:
			failedNodes.length > 0 && !summary.includes('failed')
				? `${summary} (${failedNodes.length} nodes failed/rolled back)`
				: summary,
		truncated,
		changedFiles,
		verification: {
			status: run.status === 'completed' ? 'passed' : 'failed',
			checks,
		},
		artifactRefs: [`task_inspect:dag:${run.id}`],
	};
}

export const ReviewPatchMcpOutputSchema = z.object({
	ok: z.boolean(),
	canceled: z.boolean().optional(),
	action: z.enum(['approve', 'reject', 'revise']),
	taskId: z.string(),
	state: z.string(),
	statusText: z.string(),
	changedFiles: z.array(z.string()),
	envelope: RootTaskEnvelopeMcpOutputSchema.optional(),
});

export const HubStatusPayloadSchema = z.object({
	resetMessage: z.string().nullable(),
	dbPath: z.string(),
	nodeVersion: z.string(),
	selfAgent: z.string().nullable(),
	depth: z.number().int(),
	maxDepth: z.number().int(),
	roleProfiles: z.array(
		z.object({
			name: z.string(),
			strategy: z.string(),
			targets: z.array(z.string()),
			isolate: z.boolean(),
			requireApproval: z.boolean(),
		}),
	),
	quotas: z.array(
		z.object({
			agentId: z.string(),
			harness: z.string(),
			used: z.number().int(),
			max: z.number().int(),
			windowMinutes: z.number().int(),
			allowed: z.boolean(),
		}),
	),
	quotaBands: z.array(
		z.object({
			agentId: z.string(),
			harness: z.string(),
			band: z.enum(['GREEN', 'YELLOW', 'ORANGE', 'RED', 'UNKNOWN']),
			utilization: z.number().nullable(),
			reason: z.enum(['breaker_open', 'no_quota_data', 'utilization', 'hysteresis_hold']),
		}),
	),
	breakers: z.array(
		z.object({
			key: z.string(),
			status: z.string(),
			trips: z.number().int(),
			lastError: z.string(),
		}),
	),
	telemetry24h: z.array(
		z.object({
			agentId: z.string(),
			model: z.string().nullable(),
			okCount: z.number().int(),
			total: z.number().int(),
			avgDurationMs: z.number(),
		}),
	),
	counts: z.object({
		memories: z.number().int(),
		events: z.number().int(),
		tasks: z.number().int(),
		workerRuns: z.number().int(),
		pendingApprovals: z.number().int(),
	}),
});

export const HandoffCapsulePayloadSchema = z.object({
	id: z.string(),
	contextId: z.string(),
	fromHarness: z.string(),
	toHarness: z.string(),
	reason: z.string(),
	summary: z.string(),
	memoryCount: z.number().int(),
	recentTurns: z.number().int(),
	compacted: z.boolean(),
	savedTokensPercent: z.number(),
	estimatedTokens: z.number().int(),
	createdAt: z.string(),
});

export const TaskListResultSchema = z.object({
	tasks: z.array(
		z.object({
			taskId: z.string(),
			contextId: z.string(),
			state: z.string(),
			role: z.string().nullable(),
			escalationReason: EscalationReasonSchema.nullable(),
			changedFilesCount: z.number().int(),
			runsCount: z.number().int(),
			blindReviewActive: z.boolean(),
			updatedAt: z.string(),
		}),
	),
});

export const TaskInspectResultSchema = z.object({
	taskId: z.string(),
	contextId: z.string(),
	dagRunId: z.string().nullable(),
	state: z.string(),
	role: z.string().nullable(),
	statusText: z.string(),
	changedFiles: z.array(z.string()),
	updatedAt: z.string(),
	blindReviewActive: z.boolean(),
	provenanceRedacted: z.boolean(),
	runs: z.array(z.record(z.string(), z.unknown())).optional(),
	diff: z
		.object({
			filePathFilter: z.string().nullable(),
			rawDiff: z.string(),
			files: z.array(z.record(z.string(), z.unknown())),
		})
		.optional(),
	provenance: z.array(z.record(z.string(), z.unknown())).optional(),
	reviews: z.array(z.record(z.string(), z.unknown())).optional(),
});
