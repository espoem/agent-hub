import { z } from 'zod';
import {
	buildContextEnvelope,
	prepareBlindEvalEnvelope,
	stripProvenanceBanners,
} from './contextFirewall';
import { isSimulatorExplicitlyEnabled, resolveDispatchPlan } from './dispatchPlanner';
import { DEFAULT_ORCHESTRATION_CONFIG, type OrchestrationConfig } from './orchestrationConfig';
import type { HubStore } from './store';
import type {
	ExecutionHooks,
	ExecutionRequest,
	ExecutionResult,
	HubConfig,
	JurorVoteResult,
	ModelTier,
	ResolvedDispatchCandidate,
	ReviewRoundJurorScore,
	RoleProfileConfig,
	RuntimeId,
} from './types';

export const MAX_POLL_ROUNDS = 2;
export const MIN_POLL_JURORS = 3;
export const MAX_POLL_JURORS = 4;

export interface AuthorProvenanceIdentity {
	model?: string;
	family?: string;
	runtime?: RuntimeId;
	tier?: ModelTier;
}

export const JurorVoteSchema = z.object({
	candidateLabel: z.string().min(1),
	score: z.number().min(0).max(10),
	passed: z.boolean(),
	notes: z.string().default(''),
	evidence: z
		.array(
			z.object({
				filePath: z.string().optional(),
				line: z.number().int().positive().optional(),
				finding: z.string().min(1),
			}),
		)
		.default([]),
});

export type ParsedJurorVote = z.infer<typeof JurorVoteSchema>;

export function parseJurorVote(
	rawText: string,
): { ok: true; vote: ParsedJurorVote } | { ok: false; error: string } {
	const trimmed = rawText.trim();
	const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
	const candidateJson = fenced ? fenced[1].trim() : trimmed;

	let parsedRaw: unknown;
	try {
		parsedRaw = JSON.parse(candidateJson);
	} catch {
		const start = candidateJson.indexOf('{');
		const end = candidateJson.lastIndexOf('}');
		if (start >= 0 && end > start) {
			try {
				parsedRaw = JSON.parse(candidateJson.slice(start, end + 1));
			} catch (err) {
				return { ok: false, error: err instanceof Error ? err.message : 'Invalid juror JSON' };
			}
		} else {
			return { ok: false, error: 'Juror output did not contain a JSON vote object.' };
		}
	}

	const checked = JurorVoteSchema.safeParse(parsedRaw);
	if (!checked.success) {
		return { ok: false, error: checked.error.issues.map((i) => i.message).join('; ') };
	}
	return { ok: true, vote: checked.data };
}

/**
 * Checks whether a runtime in the orchestration catalog spans multiple model families.
 * Multi-family runtimes enforce `family !== author.family`; single-family runtimes enforce distinct model/tier.
 */
export function isMultiFamilyRuntime(orchCfg: OrchestrationConfig, runtimeId: RuntimeId): boolean {
	const families = new Set<string>();
	for (const model of Object.values(orchCfg.catalog.models)) {
		if (model.supportedRuntimes.includes(runtimeId)) {
			families.add(model.family);
		}
	}
	return families.size > 1;
}

/** Checks whether a candidate model/family collides with the author that produced the artifact under review. */
export function hasAuthorCollision(
	candidate: Pick<ResolvedDispatchCandidate, 'model' | 'family' | 'runtime' | 'tier'>,
	author: AuthorProvenanceIdentity | null | undefined,
	orchCfg: OrchestrationConfig = DEFAULT_ORCHESTRATION_CONFIG,
): boolean {
	if (!author) return false;
	if (author.model && candidate.model === author.model) {
		return true;
	}
	const multiFamily = isMultiFamilyRuntime(orchCfg, candidate.runtime);
	if (multiFamily && author.family && candidate.family === author.family) {
		return true;
	}
	if (!multiFamily && author.model && candidate.model === author.model) {
		return true;
	}
	return false;
}

export function resolveAuthorProvenance(
	hubStore: HubStore,
	reviewTargetTaskId?: string,
): AuthorProvenanceIdentity | null {
	if (!reviewTargetTaskId) return null;
	const entries = hubStore.listProvenance({ taskId: reviewTargetTaskId });
	if (entries.length === 0) return null;
	const latest = entries[entries.length - 1];
	return {
		model: latest.model,
		family: latest.family,
		runtime: latest.runtime,
		tier: latest.tier,
	};
}

/**
 * Selects cross-family `independent_review` candidates avoiding collisions with the author's model/family.
 */
export function selectCrossFamilyCandidates(params: {
	cfgDoc: HubConfig;
	orchCfg?: OrchestrationConfig;
	roleProfileId: string;
	author?: AuthorProvenanceIdentity | null;
	excludeModels?: string[];
	excludeFamilies?: string[];
	req?: Pick<ExecutionRequest, 'effort' | 'allowSimulator' | 'exclude_agents'>;
}): { ok: true; candidates: ResolvedDispatchCandidate[] } | { ok: false; message: string } {
	const orchCfg = params.orchCfg ?? DEFAULT_ORCHESTRATION_CONFIG;
	const author = params.author ?? null;
	const excludeModels = [...(params.excludeModels ?? []), ...(author?.model ? [author.model] : [])];
	const excludeFamilies = [
		...(params.excludeFamilies ?? []),
		...(author?.family ? [author.family] : []),
	];

	const strictPlan = resolveDispatchPlan({
		cfgDoc: params.cfgDoc,
		orchCfg,
		roleProfileId: params.roleProfileId,
		excludeModels,
		excludeFamilies,
		req: params.req,
	});

	if (strictPlan.ok) {
		const filtered = strictPlan.candidates.filter(
			(cand) => !hasAuthorCollision(cand, author, orchCfg),
		);
		if (filtered.length > 0) {
			return { ok: true, candidates: filtered };
		}
	}

	// Single-family fallback: allow same family ONLY for single-family runtimes if model or tier differs
	const relaxedPlan = resolveDispatchPlan({
		cfgDoc: params.cfgDoc,
		orchCfg,
		roleProfileId: params.roleProfileId,
		excludeModels,
		req: params.req,
	});
	if (relaxedPlan.ok) {
		const filtered = relaxedPlan.candidates.filter((cand) => {
			if (!author) return true;
			if (isMultiFamilyRuntime(orchCfg, cand.runtime)) return false;
			if (cand.model === author.model) return false;
			return true;
		});
		if (filtered.length > 0) {
			return { ok: true, candidates: filtered };
		}
	}

	return {
		ok: false,
		message: `no_valid_model_available: no independent cross-family reviewer available for "${params.roleProfileId}" (author: ${author?.model ?? 'n/a'}/${author?.family ?? 'n/a'}).`,
	};
}

/**
 * Selects 3 to 4 `cheap`/`standard` PoLL jurors spanning strictly disjoint model families.
 */
export function selectDisjointFamilyJurors(params: {
	cfgDoc: HubConfig;
	orchCfg?: OrchestrationConfig;
	roleProfileId?: string;
	desiredCount?: number;
	allowSimulator?: boolean;
	excludeModels?: string[];
	excludeFamilies?: string[];
}): { ok: true; jurors: ResolvedDispatchCandidate[] } | { ok: false; message: string } {
	const orchCfg = params.orchCfg ?? DEFAULT_ORCHESTRATION_CONFIG;
	const roleProfileId = params.roleProfileId ?? 'juror';
	const desired = Math.max(MIN_POLL_JURORS, Math.min(MAX_POLL_JURORS, params.desiredCount ?? 3));

	const plan = resolveDispatchPlan({
		cfgDoc: params.cfgDoc,
		orchCfg,
		roleProfileId,
		excludeModels: params.excludeModels,
		excludeFamilies: params.excludeFamilies,
		req: { allowSimulator: params.allowSimulator },
	});

	if (!plan.ok) {
		return { ok: false, message: plan.escalation.message };
	}

	const picked: ResolvedDispatchCandidate[] = [];
	const seenFamilies = new Set<string>();

	// Pass 1: prefer cheap/standard tiers across disjoint families
	for (const cand of plan.candidates) {
		if (cand.tier === 'capable') continue;
		if (seenFamilies.has(cand.family)) continue;
		seenFamilies.add(cand.family);
		picked.push(cand);
		if (picked.length >= desired) break;
	}

	// Pass 2: allow additional disjoint families if needed
	if (picked.length < MIN_POLL_JURORS) {
		for (const cand of plan.candidates) {
			if (seenFamilies.has(cand.family)) continue;
			seenFamilies.add(cand.family);
			picked.push(cand);
			if (picked.length >= desired) break;
		}
	}

	if (picked.length < MIN_POLL_JURORS) {
		return {
			ok: false,
			message: `no_valid_model_available: PoLL jury requires at least ${MIN_POLL_JURORS} jurors from disjoint families (found: ${picked.length}).`,
		};
	}

	return { ok: true, jurors: picked };
}

export interface PollConsensusEvaluation {
	consensusReached: boolean;
	passed: boolean;
	winningCandidateLabel: string | null;
	unresolvedDisagreement: boolean;
	passVotes: number;
	failVotes: number;
	averageScore: number;
}

/**
 * Evaluates PoLL jury votes. Consensus requires strict majority (> 50% of jurors) agreeing on pass/fail
 * and (when evaluating multiple passed candidates) a strict majority on the winning candidate label.
 */
export function evaluatePollJuryVotes(
	votes: JurorVoteResult[],
	expectedTotalJurors = votes.length,
): PollConsensusEvaluation {
	const total = Math.max(expectedTotalJurors, votes.length);
	if (votes.length === 0 || total === 0) {
		return {
			consensusReached: false,
			passed: false,
			winningCandidateLabel: null,
			unresolvedDisagreement: true,
			passVotes: 0,
			failVotes: 0,
			averageScore: 0,
		};
	}

	const passVotes = votes.filter((v) => v.passed).length;
	const failVotes = votes.filter((v) => !v.passed).length;
	const avgScore = votes.reduce((sum, v) => sum + v.score, 0) / votes.length;

	const majorityPass = passVotes > total / 2;
	const majorityFail = failVotes > total / 2;

	if (!majorityPass && !majorityFail) {
		return {
			consensusReached: false,
			passed: false,
			winningCandidateLabel: null,
			unresolvedDisagreement: true,
			passVotes,
			failVotes,
			averageScore: Math.round(avgScore * 100) / 100,
		};
	}

	if (majorityFail) {
		return {
			consensusReached: true,
			passed: false,
			winningCandidateLabel: null,
			unresolvedDisagreement: false,
			passVotes,
			failVotes,
			averageScore: Math.round(avgScore * 100) / 100,
		};
	}

	const labelCounts = new Map<string, number>();
	for (const v of votes) {
		if (!v.passed) continue;
		labelCounts.set(v.candidateLabel, (labelCounts.get(v.candidateLabel) ?? 0) + 1);
	}
	const sortedLabels = [...labelCounts.entries()].toSorted((a, b) => b[1] - a[1]);
	const topLabel = sortedLabels[0];
	const distinctLabels = new Set(votes.map((v) => v.candidateLabel));

	// Multiple candidates tie without majority picking one winner -> unresolved disagreement
	if (distinctLabels.size > 1 && topLabel && topLabel[1] <= total / 2) {
		return {
			consensusReached: false,
			passed: false,
			winningCandidateLabel: null,
			unresolvedDisagreement: true,
			passVotes,
			failVotes,
			averageScore: Math.round(avgScore * 100) / 100,
		};
	}

	return {
		consensusReached: true,
		passed: true,
		winningCandidateLabel: topLabel ? topLabel[0] : (votes[0]?.candidateLabel ?? null),
		unresolvedDisagreement: false,
		passVotes,
		failVotes,
		averageScore: Math.round(avgScore * 100) / 100,
	};
}

export type CandidateExecutor = (
	cfgDoc: HubConfig,
	agentId: string,
	req: ExecutionRequest,
	hooks: ExecutionHooks,
	hubStore: HubStore,
) => Promise<ExecutionResult>;

/**
 * Executes an `independent_review` panel with author-collision exclusion, post-fallback collision
 * re-dispatch, anonymized reviewer findings (no agent identity leaks), and synthesis.
 */
export async function runIndependentReview(params: {
	cfgDoc: HubConfig;
	orchCfg?: OrchestrationConfig;
	roleCfg: RoleProfileConfig;
	req: ExecutionRequest;
	hooks: ExecutionHooks;
	hubStore: HubStore;
	executeCandidate: CandidateExecutor;
}): Promise<ExecutionResult> {
	const { cfgDoc, roleCfg, req, hooks, hubStore, executeCandidate } = params;
	const orchCfg = params.orchCfg ?? DEFAULT_ORCHESTRATION_CONFIG;
	const roleName = req.role || 'reviewer';
	const allowSimulator = isSimulatorExplicitlyEnabled(cfgDoc, roleCfg, req);
	const author = resolveAuthorProvenance(hubStore, req.reviewTargetTaskId);

	const forbiddenProvenance = [
		...(author?.model ? [author.model] : []),
		...(author?.family ? [author.family] : []),
		...(author?.runtime ? [author.runtime] : []),
	];
	const reviewEnvelope = buildContextEnvelope({
		contextMode: 'independent_review',
		spec: req.prompt,
		diffText: '',
		artifactPaths: req.targetFiles ?? [],
		verificationEvidence: [],
		forbiddenProvenance,
	});

	const selection = selectCrossFamilyCandidates({
		cfgDoc,
		orchCfg,
		roleProfileId: roleName,
		author,
		req,
	});

	const candidatePool: ResolvedDispatchCandidate[] = selection.ok ? selection.candidates : [];
	if (candidatePool.length === 0) {
		return {
			ok: false,
			canceled: false,
			escalationReason: 'no_valid_model_available',
			text: selection.ok
				? 'no_valid_model_available: no candidates available for independent_review.'
				: selection.message,
			hops: 0,
		};
	}

	const memberSlots = (roleCfg.members ?? roleCfg.backends ?? []).filter(
		(id) => !(req.exclude_agents ?? []).includes(id),
	);
	const targetOpinions = Math.max(1, Math.min(3, memberSlots.length || candidatePool.length));

	hooks.onProgress?.({
		phase: 'council_start',
		role: roleName,
		members: candidatePool.slice(0, targetOpinions).map((c) => c.backendId),
		message: `Independent cross-family review (${candidatePool.slice(0, targetOpinions).length} reviewers)...`,
	});

	const executedOpinions: Array<{ candidate: ResolvedDispatchCandidate; text: string }> = [];
	const usedBackends = new Set<string>();
	const collidedModels = new Set<string>();
	const collidedFamilies = new Set<string>();
	const trace: string[] = [];

	for (let i = 0; i < candidatePool.length && executedOpinions.length < targetOpinions; i++) {
		const cand = candidatePool[i];
		if (usedBackends.has(cand.backendId)) continue;
		if (collidedModels.has(cand.model)) continue;
		if (collidedFamilies.has(cand.family) && isMultiFamilyRuntime(orchCfg, cand.runtime)) continue;

		const res = await executeCandidate(
			cfgDoc,
			cand.backendId,
			{
				...req,
				contextMode: 'independent_review',
				strategy: 'council-member',
				executionOrigin: 'council-member',
				resolvedCandidate: cand,
				prompt: reviewEnvelope.renderedPrompt,
				readOnly: true,
			},
			{ signal: hooks.signal },
			hubStore,
		);

		if (res.canceled) {
			return { ok: false, canceled: true, text: res.text, hops: executedOpinions.length };
		}
		if (!res.ok) {
			trace.push(`${cand.backendId}: ${res.text}`);
			continue;
		}

		// Post-fallback collision guard: if fallback landed back on author model/family, reject and re-dispatch
		const actualIdentity: ResolvedDispatchCandidate = {
			...cand,
			model: res.model ?? cand.model,
			family: res.modelFamily ?? cand.family,
			tier: res.modelTier ?? cand.tier,
			runtime: res.runtime ?? cand.runtime,
		};
		if (hasAuthorCollision(actualIdentity, author, orchCfg)) {
			collidedModels.add(actualIdentity.model);
			if (isMultiFamilyRuntime(orchCfg, actualIdentity.runtime)) {
				collidedFamilies.add(actualIdentity.family);
			}
			trace.push(
				`${cand.backendId}: post-fallback author collision (${actualIdentity.model}/${actualIdentity.family}) — re-dispatching`,
			);
			continue;
		}

		usedBackends.add(cand.backendId);
		executedOpinions.push({
			candidate: actualIdentity,
			text: stripProvenanceBanners(res.text),
		});
	}

	if (executedOpinions.length === 0) {
		return {
			ok: false,
			canceled: false,
			escalationReason: 'no_valid_model_available',
			text: `no_valid_model_available: no independent reviewer completed the review (${trace.join('; ')}).`,
			fallbackTrace: trace,
			hops: trace.length,
		};
	}

	// Anonymized findings block (NO agent/model names leaked)
	const anonymizedFindings = executedOpinions
		.map((op, idx) => `### Independent Review #${idx + 1}\n${op.text}`)
		.join('\n\n');

	const synthPrompt = [
		'Synthesize the anonymized independent reviews below without referring to model or harness identities.',
		'',
		`### Spec\n${req.prompt}`,
		'',
		anonymizedFindings,
	].join('\n');

	const synthPlan = resolveDispatchPlan({
		cfgDoc,
		orchCfg,
		roleProfileId: roleName,
		excludeModels: author?.model ? [author.model] : [],
		req,
	});
	const synthCandidates = synthPlan.ok
		? synthPlan.candidates.filter((c) => !hasAuthorCollision(c, author, orchCfg))
		: [];
	const explicitSynthBackends = (roleCfg.synthesizer ?? []).filter(
		(id) =>
			cfgDoc.backends[id]
			&& (allowSimulator || cfgDoc.backends[id].type !== 'simulator')
			&& !(req.exclude_agents ?? []).includes(id),
	);

	// Prefer configured synthesizer candidates (including explicit test simulator synthesizer tail)
	const orderedSynths: Array<{ backendId: string; cand?: ResolvedDispatchCandidate }> = [];
	const seenSynthIds = new Set<string>();
	for (const c of synthCandidates) {
		if (!seenSynthIds.has(c.backendId)) {
			seenSynthIds.add(c.backendId);
			orderedSynths.push({ backendId: c.backendId, cand: c });
		}
	}
	for (const id of explicitSynthBackends) {
		if (!seenSynthIds.has(id)) {
			seenSynthIds.add(id);
			orderedSynths.push({ backendId: id });
		}
	}

	for (const synth of orderedSynths) {
		const synthRes = await executeCandidate(
			cfgDoc,
			synth.backendId,
			{
				...req,
				contextMode: 'independent_review',
				strategy: 'council-synth',
				executionOrigin: 'council-synth',
				resolvedCandidate: synth.cand,
				prompt: synthPrompt,
				readOnly: true,
			},
			hooks,
			hubStore,
		);
		if (synthRes.ok) {
			return {
				...synthRes,
				ok: true,
				text: stripProvenanceBanners(synthRes.text),
				fallbackTrace: trace,
				hops: executedOpinions.length,
			};
		}
	}

	return {
		ok: true,
		handledBy: `independent-review (${executedOpinions.length})`,
		text: anonymizedFindings,
		fallbackTrace: trace,
		hops: executedOpinions.length,
	};
}

/**
 * Runs a strict 3–4 disjoint-family PoLL `blind_eval` jury for up to 2 fresh randomized rounds.
 * Persists `review_rounds` without leaking `anonymizationMap` and escalates `unresolved_disagreement`.
 */
export async function runBlindEvalPanel(params: {
	cfgDoc: HubConfig;
	orchCfg?: OrchestrationConfig;
	roleCfg: RoleProfileConfig;
	req: ExecutionRequest;
	hooks: ExecutionHooks;
	hubStore: HubStore;
	executeCandidate: CandidateExecutor;
	candidatesUnderReview?: Array<{
		workerRunId: string;
		diffText?: string;
		artifactPaths?: string[];
		verificationEvidence?: Array<{
			check: string;
			status: 'passed' | 'failed' | 'skipped';
			exitCode: number | null;
			summary: string;
		}>;
		forbiddenProvenance?: string[];
	}>;
}): Promise<ExecutionResult> {
	const { cfgDoc, roleCfg, req, hooks, hubStore, executeCandidate } = params;
	const orchCfg = params.orchCfg ?? DEFAULT_ORCHESTRATION_CONFIG;
	const allowSimulator = isSimulatorExplicitlyEnabled(cfgDoc, roleCfg, req);
	const effectiveTaskId = req.taskId || req.dagRunId || req.contextId || 'blind-eval';

	const candidates =
		params.candidatesUnderReview && params.candidatesUnderReview.length >= 2
			? params.candidatesUnderReview
			: [
					{
						workerRunId: `${effectiveTaskId}-cand-1`,
						diffText: req.prompt,
						artifactPaths: req.targetFiles ?? [],
						verificationEvidence: [],
					},
					{
						workerRunId: `${effectiveTaskId}-cand-2`,
						diffText: '',
						artifactPaths: req.targetFiles ?? [],
						verificationEvidence: [],
					},
				];

	let lastRoundId: string | undefined;
	let lastVotes: JurorVoteResult[] = [];

	for (let roundIdx = 1 as 1 | 2; roundIdx <= MAX_POLL_ROUNDS; roundIdx = (roundIdx + 1) as 1 | 2) {
		const jurySelection = selectDisjointFamilyJurors({
			cfgDoc,
			orchCfg,
			roleProfileId: req.role || 'juror',
			desiredCount: 3,
			allowSimulator,
			excludeModels: [],
		});

		if (!jurySelection.ok) {
			return {
				ok: false,
				canceled: false,
				escalationReason: 'no_valid_model_available',
				text: jurySelection.message,
				hops: roundIdx - 1,
			};
		}

		const prepared = prepareBlindEvalEnvelope({
			contextMode: 'blind_eval',
			spec: req.prompt,
			rubric: [
				{
					criterion: 'Correctness & Spec Adherence',
					weight: 1,
					description: 'Verify correctness, edge cases, and absence of defects.',
				},
			],
			candidates,
		});

		const roundRecord = hubStore.createReviewRound({
			taskId: effectiveTaskId,
			dagRunId: req.dagRunId ?? null,
			roundIndex: roundIdx,
			pattern: 'blind_eval',
			status: 'in_progress',
			anonymizationMap: prepared.anonymizationMap,
		});
		lastRoundId = roundRecord.id;

		const jurorPrompt = [
			prepared.envelope.renderedPrompt,
			'',
			'Return ONLY a single JSON object matching:',
			'{"candidateLabel":"Candidate-A","score":8,"passed":true,"notes":"short rationale","evidence":[{"finding":"concrete check"}]}',
		].join('\n');

		const votes: JurorVoteResult[] = [];
		const jurorScores: ReviewRoundJurorScore[] = [];
		const evidenceItems: Array<{ filePath?: string; line?: number; finding: string }> = [];

		for (const juror of jurySelection.jurors) {
			const res = await executeCandidate(
				cfgDoc,
				juror.backendId,
				{
					...req,
					contextMode: 'blind_eval',
					strategy: 'council-member',
					executionOrigin: 'council-member',
					resolvedCandidate: juror,
					prompt: jurorPrompt,
					readOnly: true,
				},
				{ signal: hooks.signal },
				hubStore,
			);

			if (res.canceled) {
				hubStore.updateReviewRound(roundRecord.id, { status: 'aborted' });
				return { ok: false, canceled: true, text: res.text, reviewRoundId: roundRecord.id };
			}

			if (!res.ok) continue;

			const parsed = parseJurorVote(res.text);
			if (!parsed.ok) continue;

			votes.push({
				jurorId: juror.backendId,
				runtime: res.runtime ?? juror.runtime,
				model: res.model ?? juror.model,
				family: res.modelFamily ?? juror.family,
				tier: res.modelTier ?? juror.tier,
				candidateLabel: parsed.vote.candidateLabel,
				score: parsed.vote.score,
				passed: parsed.vote.passed,
				notes: stripProvenanceBanners(parsed.vote.notes),
			});
			jurorScores.push({
				jurorId: juror.backendId,
				candidateLabel: parsed.vote.candidateLabel,
				score: parsed.vote.score,
				passed: parsed.vote.passed,
				notes: stripProvenanceBanners(parsed.vote.notes),
			});
			for (const ev of parsed.vote.evidence) {
				evidenceItems.push(ev);
			}
		}

		lastVotes = votes;
		const consensus = evaluatePollJuryVotes(votes, jurySelection.jurors.length);

		if (consensus.consensusReached && !consensus.unresolvedDisagreement) {
			hubStore.updateReviewRound(roundRecord.id, {
				status: 'completed',
				jurorScores,
				evidence: evidenceItems,
				unresolvedDisagreement: false,
			});

			const winnerRunId = consensus.winningCandidateLabel
				? (prepared.anonymizationMap[consensus.winningCandidateLabel]
					?? consensus.winningCandidateLabel)
				: null;

			return {
				ok: true,
				handledBy: `poll-jury (${votes.length} jurors, round ${roundIdx})`,
				text: JSON.stringify(
					{
						roundIndex: roundIdx,
						passed: consensus.passed,
						winningCandidateLabel: consensus.winningCandidateLabel,
						winnerRunId,
						passVotes: consensus.passVotes,
						failVotes: consensus.failVotes,
						averageScore: consensus.averageScore,
					},
					null,
					2,
				),
				reviewRoundId: roundRecord.id,
				jurorVotes: votes,
				hops: roundIdx,
			};
		}

		const isFinalRound = roundIdx === MAX_POLL_ROUNDS;
		hubStore.updateReviewRound(roundRecord.id, {
			status: isFinalRound ? 'escalated' : 'completed',
			jurorScores,
			evidence: evidenceItems,
			unresolvedDisagreement: true,
		});
	}

	return {
		ok: false,
		canceled: false,
		escalationReason: 'unresolved_disagreement',
		reviewRoundId: lastRoundId,
		jurorVotes: lastVotes,
		text: `unresolved_disagreement: PoLL jury failed to reach consensus after ${MAX_POLL_ROUNDS} rounds (${lastVotes.length} valid votes).`,
		hops: MAX_POLL_ROUNDS,
	};
}
