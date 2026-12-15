import { statSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import { RUNTIME_IDS, RuntimeIdSchema, toErrorMessage } from './errors';
import type {
	ArtifactMode,
	ContextMode,
	EffortLevel,
	ExecutionRoute,
	ModelCandidateEntry,
	ModelCandidateSpec,
	HubConfig,
	ModelTier,
	OwnershipMode,
	RoleProfileConfig,
	RoleType,
	RuntimeCatalogSnapshot,
	RuntimeId,
} from './types';

export const ROLE_TYPES = [
	'dispatcher',
	'orchestrator',
	'scout',
	'researcher',
	'planner',
	'architect',
	'implementer',
	'verifier',
	'reviewer',
	'juror',
	'challenger',
	'integrator',
	'advisor',
	'designer',
] as const satisfies readonly RoleType[];

export const MODEL_TIERS = ['cheap', 'standard', 'capable'] as const satisfies readonly ModelTier[];

export const EFFORT_LEVELS = [
	'none',
	'minimal',
	'low',
	'medium',
	'high',
	'xhigh',
	'max',
] as const satisfies readonly EffortLevel[];

export const EXECUTION_ROUTES = [
	'inline',
	'ephemeral',
	'durable',
] as const satisfies readonly ExecutionRoute[];

export const CONTEXT_MODES = [
	'minimal_handoff',
	'decision_context',
	'independent_review',
	'blind_eval',
] as const satisfies readonly ContextMode[];

export const OWNERSHIP_MODES = [
	'root_owned',
	'worker_owned',
	'subtree_owned',
	'review_only',
] as const satisfies readonly OwnershipMode[];

export const ARTIFACT_MODES = [
	'none',
	'findings',
	'plan',
	'architecture',
	'implementation',
	'review',
	'design',
	'integration',
] as const satisfies readonly ArtifactMode[];

export const HIGH_RISK_TRIGGERS = [
	'security_sensitive',
	'public_contract',
	'migration',
	'architectural',
	'broad_scope',
	'unresolved_disagreement',
] as const;

export const RoleTypeSchema = z.enum(ROLE_TYPES);
export const ModelTierSchema = z.enum(MODEL_TIERS);
export const EffortLevelSchema = z.enum(EFFORT_LEVELS);
export const ExecutionRouteSchema = z.enum(EXECUTION_ROUTES);
export const ContextModeSchema = z.enum(CONTEXT_MODES);
export const OwnershipModeSchema = z.enum(OWNERSHIP_MODES);
export const ArtifactModeSchema = z.enum(ARTIFACT_MODES);

export const ModelPricingHintSchema = z.object({
	inputPer1MUsd: z.number().nonnegative().optional(),
	outputPer1MUsd: z.number().nonnegative().optional(),
	costPerCallUsd: z.number().nonnegative().optional(),
});

export const ModelCatalogEntrySchema = z.object({
	family: z.string().trim().min(1),
	supportedRuntimes: z.array(RuntimeIdSchema).min(1),
	allowedEfforts: z.array(EffortLevelSchema).min(1),
	capabilities: z.array(z.string().trim().min(1)),
	tier: ModelTierSchema.optional(),
	frontier: z.boolean().optional(),
	pricing: ModelPricingHintSchema.optional(),
	description: z.string().optional(),
});

export type ModelCatalogEntry = z.infer<typeof ModelCatalogEntrySchema>;

export const ModelCandidateSpecSchema = z.object({
	runtime: RuntimeIdSchema.optional(),
	model: z.string().trim().min(1),
	effort: EffortLevelSchema.optional(),
});

export const ModelCandidateEntrySchema = z.union([
	z.string().trim().min(1),
	ModelCandidateSpecSchema,
]);

export const RoleRoutingConfigSchema = z.object({
	routes: z.array(ExecutionRouteSchema).min(1),
	default_route: ExecutionRouteSchema,
	context_mode: ContextModeSchema,
	ownership: OwnershipModeSchema,
	artifact_mode: ArtifactModeSchema,
	can_nest: z.boolean(),
	allowed_artifact_modes: z.array(ArtifactModeSchema).min(1),
});

export const OrchestrationRoleProfileSchema = z.object({
	role_type: RoleTypeSchema,
	model_tier: ModelTierSchema,
	effort: EffortLevelSchema.optional(),
	read_only: z.boolean().optional(),
	isolate: z.boolean().optional(),
	requireApproval: z.boolean().optional(),
	strategy: z.enum(['fallback', 'race', 'council']).optional(),
	capabilities: z.array(z.string().trim().min(1)).optional(),
	backends: z.array(z.string().trim().min(1)).optional(),
	members: z.array(z.string().trim().min(1)).optional(),
	synthesizer: z.array(z.string().trim().min(1)).optional(),
	hedgeDelayMs: z.number().int().min(0).optional(),
	isolationMode: z.enum(['worktree', 'cow']).optional(),
	models: z.array(ModelCandidateEntrySchema).min(1),
	routing: RoleRoutingConfigSchema,
	description: z.string().optional(),
});

export type OrchestrationRoleProfile = z.infer<typeof OrchestrationRoleProfileSchema>;

export const RuntimeOrchestrationConfigSchema = z.object({
	provider: z.string().trim().min(1),
	spawn_parent: z.boolean(),
	adapter: z.string().optional(),
	tier_map: z.partialRecord(ModelTierSchema, z.string().trim().min(1)).optional(),
	models: z.partialRecord(ModelTierSchema, z.string().trim().min(1)),
	fallbacks: z.partialRecord(ModelTierSchema, z.array(ModelCandidateEntrySchema)),
	effort_map: z.partialRecord(EffortLevelSchema, z.string().trim().min(1)).optional(),
	enabled: z.boolean().optional(),
	healthy: z.boolean().optional(),
});

export type RuntimeOrchestrationConfig = z.infer<typeof RuntimeOrchestrationConfigSchema>;

export const OrchestrationEffortConfigSchema = z.object({
	default: EffortLevelSchema,
	by_tier: z.partialRecord(ModelTierSchema, EffortLevelSchema),
	by_model: z.record(z.string().trim().min(1), EffortLevelSchema),
	by_role_type: z.partialRecord(RoleTypeSchema, EffortLevelSchema),
});

const BaseOrchestrationConfigSchema = z.object({
	version: z.string().trim().min(1),
	max_depth: z.number().int().min(1).max(5),
	high_risk_triggers: z.array(z.string().trim().min(1)).min(6),
	catalog: z.object({
		models: z.record(z.string().trim().min(1), ModelCatalogEntrySchema),
	}),
	effort: OrchestrationEffortConfigSchema,
	runtimes: z.record(RuntimeIdSchema, RuntimeOrchestrationConfigSchema),
	roleProfiles: z.record(z.string().trim().min(1), OrchestrationRoleProfileSchema),
	prompts: z
		.object({
			roles: z.partialRecord(RoleTypeSchema, z.string()).optional(),
			model_groups: z.record(z.string(), z.string()).optional(),
		})
		.optional(),
});

export type OrchestrationConfig = z.infer<typeof BaseOrchestrationConfigSchema>;

function normalizeCandidate(entry: ModelCandidateEntry): ModelCandidateSpec {
	return typeof entry === 'string' ? { model: entry } : entry;
}

const MULTI_FAMILY_REVIEW_ROLES = new Set<RoleType>(['reviewer', 'juror', 'challenger']);

export const OrchestrationConfigSchema = BaseOrchestrationConfigSchema.superRefine((cfg, ctx) => {
	const modelsCatalog = cfg.catalog.models;

	// 1. Validate required high-risk triggers are present
	for (const trigger of HIGH_RISK_TRIGGERS) {
		if (!cfg.high_risk_triggers.includes(trigger)) {
			ctx.addIssue({
				code: 'custom',
				path: ['high_risk_triggers'],
				message: `Missing required high_risk_trigger "${trigger}".`,
			});
		}
	}

	// 2. Referential integrity for effort.by_model
	for (const modelId of Object.keys(cfg.effort.by_model)) {
		if (!modelsCatalog[modelId]) {
			ctx.addIssue({
				code: 'custom',
				path: ['effort', 'by_model', modelId],
				message: `effort.by_model references unknown model "${modelId}".`,
			});
		}
	}

	// 3. Referential integrity for runtimes.{models, fallbacks}
	for (const runtimeId of RUNTIME_IDS) {
		const rt = cfg.runtimes[runtimeId];
		if (!rt) continue;

		for (const tier of MODEL_TIERS) {
			const tierModel = rt.models[tier];
			if (tierModel) {
				const meta = modelsCatalog[tierModel];
				if (!meta) {
					ctx.addIssue({
						code: 'custom',
						path: ['runtimes', runtimeId, 'models', tier],
						message: `runtimes.${runtimeId}.models.${tier} references unknown model "${tierModel}".`,
					});
				} else if (!meta.supportedRuntimes.includes(runtimeId)) {
					ctx.addIssue({
						code: 'custom',
						path: ['runtimes', runtimeId, 'models', tier],
						message: `Model "${tierModel}" does not declare "${runtimeId}" in supportedRuntimes.`,
					});
				}
			}

			const fbList = rt.fallbacks[tier] ?? [];
			if (fbList.length === 0) {
				ctx.addIssue({
					code: 'custom',
					path: ['runtimes', runtimeId, 'fallbacks', tier],
					message: `runtimes.${runtimeId}.fallbacks.${tier} must not be empty.`,
				});
			}
			fbList.forEach((rawEntry, idx) => {
				const spec = normalizeCandidate(rawEntry);
				const meta = modelsCatalog[spec.model];
				if (!meta) {
					ctx.addIssue({
						code: 'custom',
						path: ['runtimes', runtimeId, 'fallbacks', tier, idx],
						message: `Fallback references unknown model "${spec.model}".`,
					});
					return;
				}
				const targetRt = spec.runtime ?? runtimeId;
				if (targetRt !== runtimeId) {
					ctx.addIssue({
						code: 'custom',
						path: ['runtimes', runtimeId, 'fallbacks', tier, idx, 'runtime'],
						message: `Runtime fallback under "${runtimeId}" cannot declare mismatched runtime "${targetRt}".`,
					});
				}
				if (!meta.supportedRuntimes.includes(runtimeId)) {
					ctx.addIssue({
						code: 'custom',
						path: ['runtimes', runtimeId, 'fallbacks', tier, idx],
						message: `Fallback model "${spec.model}" does not support runtime "${runtimeId}".`,
					});
				}
			});
		}
	}

	// 4. RoleProfile invariants
	for (const [profileId, profile] of Object.entries(cfg.roleProfiles)) {
		if (!profile.routing.routes.includes(profile.routing.default_route)) {
			ctx.addIssue({
				code: 'custom',
				path: ['roleProfiles', profileId, 'routing', 'default_route'],
				message: `default_route "${profile.routing.default_route}" must be included in routing.routes.`,
			});
		}
		if (!profile.routing.allowed_artifact_modes.includes(profile.routing.artifact_mode)) {
			ctx.addIssue({
				code: 'custom',
				path: ['roleProfiles', profileId, 'routing', 'artifact_mode'],
				message: `artifact_mode "${profile.routing.artifact_mode}" must be included in allowed_artifact_modes.`,
			});
		}
		if (profile.routing.can_nest) {
			if (
				profile.role_type !== 'orchestrator'
				|| profile.routing.default_route !== 'durable'
				|| !profile.routing.routes.includes('durable')
			) {
				ctx.addIssue({
					code: 'custom',
					path: ['roleProfiles', profileId, 'routing', 'can_nest'],
					message:
						'can_nest: true is only permitted on role_type "orchestrator" with route "durable".',
				});
			}
		}

		const requiredCaps = profile.capabilities ?? [];
		const seenFamilies = new Set<string>();

		profile.models.forEach((rawEntry, idx) => {
			const spec = normalizeCandidate(rawEntry);
			const meta = modelsCatalog[spec.model];
			if (!meta) {
				ctx.addIssue({
					code: 'custom',
					path: ['roleProfiles', profileId, 'models', idx],
					message: `Role profile "${profileId}" references unknown model "${spec.model}".`,
				});
				return;
			}
			if (spec.runtime && !meta.supportedRuntimes.includes(spec.runtime)) {
				ctx.addIssue({
					code: 'custom',
					path: ['roleProfiles', profileId, 'models', idx, 'runtime'],
					message: `Model "${spec.model}" does not declare runtime "${spec.runtime}" in supportedRuntimes.`,
				});
			}
			for (const cap of requiredCaps) {
				if (!meta.capabilities.includes(cap)) {
					ctx.addIssue({
						code: 'custom',
						path: ['roleProfiles', profileId, 'models', idx],
						message: `Model "${spec.model}" lacks required capability "${cap}" for profile "${profileId}".`,
					});
				}
			}
			seenFamilies.add(meta.family);
		});

		if (MULTI_FAMILY_REVIEW_ROLES.has(profile.role_type) && seenFamilies.size < 2) {
			ctx.addIssue({
				code: 'custom',
				path: ['roleProfiles', profileId, 'models'],
				message: `Multi-family role "${profileId}" (${profile.role_type}) requires at least 2 distinct model families (found ${seenFamilies.size}).`,
			});
		}

		// Guarantee non-empty valid fallback path per (roleProfile, runtime) or cross-runtime
		const productionRuntimes = RUNTIME_IDS.filter((rtId) => {
			if (rtId === 'hub-simulator') return false;
			const rtCfg = cfg.runtimes[rtId];
			return rtCfg && rtCfg.enabled !== false && rtCfg.healthy !== false;
		});
		if (productionRuntimes.length === 0) {
			ctx.addIssue({
				code: 'custom',
				path: ['runtimes'],
				message: 'At least one healthy non-simulator runtime is required.',
			});
		} else {
			for (const rtId of productionRuntimes) {
				const chainRes = resolveFallbackChain(cfg as OrchestrationConfig, {
					roleProfileId: profileId,
					preferredRuntime: rtId,
					allowSimulator: false,
				});
				if (!chainRes.ok) {
					ctx.addIssue({
						code: 'custom',
						path: ['roleProfiles', profileId],
						message: `No valid fallback path for (${profileId}, ${rtId}) even cross-runtime.`,
					});
				}
			}
		}
	}
});

export const DEFAULT_ORCHESTRATION_CONFIG: OrchestrationConfig = {
	version: '2026-12-04',
	max_depth: 5,
	high_risk_triggers: [...HIGH_RISK_TRIGGERS],
	catalog: {
		models: {
			'claude-haiku-5-5': {
				family: 'anthropic',
				tier: 'cheap',
				supportedRuntimes: [
					'claude-code',
					'opencode',
					'pi',
					'copilot',
					'amp',
					'codex',
					'openrouter',
				],
				allowedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
				capabilities: ['thinking', 'images'],
				pricing: { costPerCallUsd: 0.02 },
			},
			'claude-sonnet-5-5': {
				family: 'anthropic',
				tier: 'standard',
				frontier: true,
				supportedRuntimes: [
					'claude-code',
					'antigravity',
					'opencode',
					'pi',
					'copilot',
					'amp',
					'codex',
					'openrouter',
				],
				allowedEfforts: ['low', 'medium', 'high', 'xhigh'],
				capabilities: ['thinking', 'images'],
				pricing: { costPerCallUsd: 0.09 },
			},
			'claude-opus-5-5': {
				family: 'anthropic',
				tier: 'capable',
				frontier: true,
				supportedRuntimes: [
					'claude-code',
					'antigravity',
					'opencode',
					'pi',
					'copilot',
					'amp',
					'codex',
					'openrouter',
				],
				allowedEfforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'],
				capabilities: ['thinking', 'images'],
				pricing: { costPerCallUsd: 0.18 },
			},
			'gemini-4-neon': {
				family: 'google',
				tier: 'capable',
				frontier: true,
				supportedRuntimes: ['antigravity', 'opencode', 'pi', 'openrouter'],
				allowedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
				capabilities: ['thinking', 'images'],
				pricing: { costPerCallUsd: 0.12 },
			},
			'gemini-4-carbon': {
				family: 'google',
				tier: 'capable',
				frontier: true,
				supportedRuntimes: ['antigravity', 'opencode', 'pi', 'openrouter'],
				allowedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
				capabilities: ['thinking', 'images'],
				pricing: { costPerCallUsd: 0.11 },
			},
			'gemini-4-hydrogen': {
				family: 'google',
				tier: 'standard',
				supportedRuntimes: ['antigravity', 'opencode', 'pi', 'openrouter'],
				allowedEfforts: ['low', 'medium', 'high', 'xhigh'],
				capabilities: ['thinking', 'images'],
				pricing: { costPerCallUsd: 0.05 },
			},
			'gemini-pro-orchestrator': {
				family: 'google',
				tier: 'capable',
				frontier: true,
				supportedRuntimes: ['antigravity'],
				allowedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
				capabilities: ['thinking', 'images'],
				pricing: { costPerCallUsd: 0.1 },
			},
			'gemini-pro-orchestrator-argon': {
				family: 'google',
				tier: 'standard',
				supportedRuntimes: ['antigravity'],
				allowedEfforts: ['low', 'medium', 'high', 'xhigh'],
				capabilities: ['thinking', 'images'],
				pricing: { costPerCallUsd: 0.06 },
			},
			'gemini-pro-orchestrator-neon': {
				family: 'google',
				tier: 'capable',
				frontier: true,
				supportedRuntimes: ['antigravity'],
				allowedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
				capabilities: ['thinking', 'images'],
				pricing: { costPerCallUsd: 0.12 },
			},
			'gpt-6.1-sol': {
				family: 'openai',
				tier: 'capable',
				frontier: true,
				supportedRuntimes: ['copilot', 'codex', 'opencode', 'pi', 'openrouter'],
				allowedEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
				capabilities: ['thinking', 'images'],
				pricing: { costPerCallUsd: 0.14 },
			},
			'gpt-6-luna': {
				family: 'openai',
				tier: 'cheap',
				supportedRuntimes: ['opencode', 'pi', 'copilot', 'codex', 'amp', 'openrouter'],
				allowedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
				capabilities: ['thinking', 'images'],
				pricing: { costPerCallUsd: 0.02 },
			},
			'glm-5.3-flash': {
				family: 'glm',
				tier: 'cheap',
				supportedRuntimes: ['opencode', 'pi', 'openrouter'],
				allowedEfforts: ['none', 'low', 'medium', 'high'],
				capabilities: ['thinking', 'images'],
				pricing: { costPerCallUsd: 0.01 },
			},
			'glm-5.4': {
				family: 'glm',
				tier: 'standard',
				supportedRuntimes: ['opencode', 'pi', 'openrouter'],
				allowedEfforts: ['low', 'medium', 'high', 'xhigh'],
				capabilities: ['thinking', 'images'],
				pricing: { costPerCallUsd: 0.04 },
			},
			'deepseek-v4.1-flash': {
				family: 'deepseek',
				tier: 'cheap',
				supportedRuntimes: ['opencode', 'pi', 'amp', 'openrouter'],
				allowedEfforts: ['none', 'low', 'medium', 'high'],
				capabilities: ['thinking'],
				pricing: { costPerCallUsd: 0.01 },
			},
			'muse-ember-1.1-free': {
				family: 'muse',
				tier: 'cheap',
				supportedRuntimes: ['opencode', 'pi', 'openrouter'],
				allowedEfforts: ['none', 'low', 'medium', 'high'],
				capabilities: ['thinking'],
				pricing: { costPerCallUsd: 0 },
			},
			'subq-savant-1.4-free': {
				family: 'subq',
				tier: 'standard',
				supportedRuntimes: ['opencode', 'pi', 'openrouter'],
				allowedEfforts: ['none', 'low', 'medium', 'high', 'xhigh'],
				capabilities: ['thinking'],
				pricing: { costPerCallUsd: 0 },
			},
			'hy4-flash': {
				family: 'hy',
				tier: 'cheap',
				supportedRuntimes: ['opencode', 'pi', 'openrouter'],
				allowedEfforts: ['none', 'low', 'medium'],
				capabilities: [],
				pricing: { costPerCallUsd: 0.005 },
			},
			'muse-spark-1.3-contributor': {
				family: 'muse',
				tier: 'standard',
				frontier: true,
				supportedRuntimes: ['opencode', 'pi', 'amp', 'openrouter'],
				allowedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
				capabilities: ['thinking'],
				pricing: { costPerCallUsd: 0.05 },
			},
			'minimax-m4': {
				family: 'minimax',
				tier: 'standard',
				supportedRuntimes: ['opencode', 'pi', 'openrouter'],
				allowedEfforts: ['low', 'medium', 'high'],
				capabilities: ['thinking', 'images'],
				pricing: { costPerCallUsd: 0.03 },
			},
			'grok-4.7': {
				family: 'xai',
				tier: 'capable',
				frontier: true,
				supportedRuntimes: ['opencode', 'pi', 'copilot', 'codex', 'amp', 'openrouter'],
				allowedEfforts: ['low', 'medium', 'high', 'xhigh'],
				capabilities: ['thinking'],
				pricing: { costPerCallUsd: 0.1 },
			},
			'kimi-k3.1-pro': {
				family: 'kimi',
				tier: 'capable',
				frontier: true,
				supportedRuntimes: ['pi', 'opencode', 'openrouter'],
				allowedEfforts: ['low', 'medium', 'high'],
				capabilities: ['thinking'],
				pricing: { costPerCallUsd: 0.09 },
			},
			'qwen4-local-14b': {
				family: 'qwen',
				tier: 'standard',
				supportedRuntimes: ['local-llm'],
				allowedEfforts: ['none', 'low', 'medium', 'high'],
				capabilities: ['thinking'],
				pricing: { costPerCallUsd: 0 },
			},
			'hub-sim-v1': {
				family: 'simulator',
				tier: 'cheap',
				supportedRuntimes: ['hub-simulator'],
				allowedEfforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
				capabilities: ['thinking', 'images'],
				pricing: { costPerCallUsd: 0 },
			},
			'beam-contributor': {
				family: 'beam',
				tier: 'standard',
				supportedRuntimes: ['opencode', 'pi', 'openrouter'],
				allowedEfforts: ['low', 'medium', 'high'],
				capabilities: ['thinking'],
				pricing: { costPerCallUsd: 0.03 },
			},
			'longcat-2.5': {
				family: 'longcat',
				tier: 'standard',
				supportedRuntimes: ['opencode', 'pi', 'openrouter'],
				allowedEfforts: ['none', 'low', 'medium', 'high'],
				capabilities: ['thinking'],
				pricing: { costPerCallUsd: 0.02 },
			},
			'deepseek-v4-pro': {
				family: 'deepseek',
				tier: 'capable',
				frontier: true,
				supportedRuntimes: ['pi', 'opencode', 'openrouter'],
				allowedEfforts: ['low', 'medium', 'high', 'xhigh'],
				capabilities: ['thinking'],
				pricing: { costPerCallUsd: 0.06 },
			},
			'minimax-m3.1-flash': {
				family: 'minimax',
				tier: 'cheap',
				supportedRuntimes: ['pi', 'opencode', 'openrouter'],
				allowedEfforts: ['none', 'low', 'medium', 'high'],
				capabilities: ['thinking'],
				pricing: { costPerCallUsd: 0.01 },
			},
		},
	},
	effort: {
		default: 'medium',
		by_tier: {
			cheap: 'low',
			standard: 'medium',
			capable: 'high',
		},
		by_model: {
			'claude-haiku-5-5': 'low',
			'claude-sonnet-5-5': 'medium',
			'claude-opus-5-5': 'high',
			'gemini-4-neon': 'high',
			'gemini-4-carbon': 'high',
			'gemini-4-hydrogen': 'medium',
			'gpt-6.1-sol': 'xhigh',
			'gpt-6-luna': 'low',
			'glm-5.3-flash': 'low',
			'glm-5.4': 'medium',
			'deepseek-v4.1-flash': 'low',
			'hy4-flash': 'low',
			'muse-spark-1.3-contributor': 'high',
			'minimax-m4': 'medium',
			'grok-4.7': 'high',
			'kimi-k3.1-pro': 'high',
		},
		by_role_type: {
			dispatcher: 'low',
			orchestrator: 'medium',
			scout: 'low',
			researcher: 'low',
			planner: 'high',
			architect: 'high',
			implementer: 'medium',
			verifier: 'medium',
			reviewer: 'high',
			juror: 'low',
			challenger: 'high',
			integrator: 'high',
			advisor: 'high',
			designer: 'medium',
		},
	},
	runtimes: {
		antigravity: {
			provider: 'google-subscription',
			spawn_parent: false,
			tier_map: {
				cheap: 'flash_lite',
				standard: 'flash',
				capable: 'pro',
			},
			models: {
				cheap: 'gemini-4-hydrogen',
				standard: 'gemini-4-hydrogen',
				capable: 'gemini-4-neon',
			},
			fallbacks: {
				cheap: [{ model: 'gemini-4-hydrogen', effort: 'low' }, 'claude-sonnet-5-5'],
				standard: ['gemini-4-hydrogen', 'claude-sonnet-5-5'],
				capable: ['gemini-4-neon', 'gemini-4-carbon', 'claude-opus-5-5'],
			},
		},
		'claude-code': {
			provider: 'anthropic',
			spawn_parent: false,
			tier_map: {
				cheap: 'haiku',
				standard: 'sonnet',
				capable: 'opus',
			},
			models: {
				cheap: 'claude-haiku-5-5',
				standard: 'claude-sonnet-5-5',
				capable: 'claude-opus-5-5',
			},
			fallbacks: {
				cheap: ['claude-haiku-5-5', 'claude-sonnet-5-5'],
				standard: ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5'],
				capable: ['claude-opus-5-5', 'claude-sonnet-5-5'],
			},
		},
		opencode: {
			provider: 'opencode-go',
			spawn_parent: true,
			models: {
				cheap: 'muse-ember-1.1-free',
				standard: 'subq-savant-1.4-free',
				capable: 'deepseek-v4.1-flash',
			},
			fallbacks: {
				cheap: [
					'muse-ember-1.1-free',
					'subq-savant-1.4-free',
					'deepseek-v4.1-flash',
					'glm-5.3-flash',
					{ model: 'gpt-6-luna', effort: 'low' },
					{ model: 'claude-haiku-5-5', effort: 'low' },
					'hy4-flash',
				],
				standard: [
					'muse-ember-1.1-free',
					'subq-savant-1.4-free',
					'deepseek-v4.1-flash',
					'muse-spark-1.3-contributor',
					'glm-5.4',
					'minimax-m4',
					'gemini-4-hydrogen',
					'claude-sonnet-5-5',
				],
				capable: [
					'subq-savant-1.4-free',
					'muse-ember-1.1-free',
					'deepseek-v4.1-flash',
					'grok-4.7',
					'gemini-4-neon',
					'claude-opus-5-5',
					'kimi-k3.1-pro',
					'muse-spark-1.3-contributor',
				],
			},
		},
		pi: {
			provider: 'opencode-go',
			spawn_parent: false,
			models: {
				cheap: 'deepseek-v4.1-flash',
				standard: 'muse-spark-1.3-contributor',
				capable: 'kimi-k3.1-pro',
			},
			fallbacks: {
				cheap: [
					'glm-5.3-flash',
					'deepseek-v4.1-flash',
					{ model: 'gpt-6-luna', effort: 'low' },
					{ model: 'claude-haiku-5-5', effort: 'low' },
					'hy4-flash',
				],
				standard: [
					'muse-spark-1.3-contributor',
					'glm-5.4',
					'minimax-m4',
					'gemini-4-hydrogen',
					'claude-sonnet-5-5',
				],
				capable: [
					'kimi-k3.1-pro',
					'grok-4.7',
					'gemini-4-neon',
					'claude-opus-5-5',
					'muse-spark-1.3-contributor',
				],
			},
			effort_map: {
				none: 'off',
				minimal: 'minimal',
				low: 'low',
				medium: 'medium',
				high: 'high',
				xhigh: 'xhigh',
				max: 'max',
			},
		},
		copilot: {
			provider: 'copilot',
			spawn_parent: false,
			models: {
				cheap: 'claude-haiku-5-5',
				standard: 'gpt-6.1-sol',
				capable: 'gpt-6.1-sol',
			},
			fallbacks: {
				cheap: [{ model: 'gpt-6-luna', effort: 'low' }, 'claude-haiku-5-5'],
				standard: ['gpt-6.1-sol', 'claude-sonnet-5-5', 'grok-4.7'],
				capable: ['gpt-6.1-sol', 'claude-opus-5-5', 'grok-4.7'],
			},
		},
		amp: {
			provider: 'opencode-go',
			spawn_parent: false,
			tier_map: {
				cheap: 'rush',
				standard: 'smart',
				capable: 'deep',
			},
			models: {
				cheap: 'deepseek-v4.1-flash',
				standard: 'muse-spark-1.3-contributor',
				capable: 'grok-4.7',
			},
			fallbacks: {
				cheap: [
					{ model: 'gpt-6-luna', effort: 'low' },
					{ model: 'claude-haiku-5-5', effort: 'low' },
					'deepseek-v4.1-flash',
				],
				standard: ['muse-spark-1.3-contributor', 'claude-sonnet-5-5'],
				capable: ['grok-4.7', 'claude-opus-5-5', 'muse-spark-1.3-contributor'],
			},
		},
		codex: {
			provider: 'openai',
			spawn_parent: false,
			models: {
				cheap: 'gpt-6-luna',
				standard: 'gpt-6.1-sol',
				capable: 'gpt-6.1-sol',
			},
			fallbacks: {
				cheap: ['gpt-6-luna', 'claude-haiku-5-5'],
				standard: ['gpt-6.1-sol', 'claude-sonnet-5-5', 'grok-4.7'],
				capable: ['gpt-6.1-sol', 'claude-opus-5-5', 'grok-4.7'],
			},
			effort_map: {
				none: 'none',
				minimal: 'minimal',
				low: 'low',
				medium: 'medium',
				high: 'high',
				xhigh: 'xhigh',
				max: 'xhigh',
			},
		},
		openrouter: {
			provider: 'openrouter',
			spawn_parent: false,
			models: {
				cheap: 'deepseek-v4.1-flash',
				standard: 'glm-5.4',
				capable: 'grok-4.7',
			},
			fallbacks: {
				cheap: [
					'deepseek-v4.1-flash',
					'glm-5.3-flash',
					'hy4-flash',
					'gpt-6-luna',
					'claude-haiku-5-5',
				],
				standard: ['glm-5.4', 'minimax-m4', 'gemini-4-hydrogen', 'claude-sonnet-5-5'],
				capable: ['grok-4.7', 'gemini-4-neon', 'claude-opus-5-5', 'kimi-k3.1-pro'],
			},
		},
		'local-llm': {
			provider: 'ollama',
			spawn_parent: false,
			models: {
				cheap: 'qwen4-local-14b',
				standard: 'qwen4-local-14b',
				capable: 'qwen4-local-14b',
			},
			fallbacks: {
				cheap: ['qwen4-local-14b'],
				standard: ['qwen4-local-14b'],
				capable: ['qwen4-local-14b'],
			},
		},
		'hub-simulator': {
			provider: 'simulator',
			spawn_parent: false,
			models: {
				cheap: 'hub-sim-v1',
				standard: 'hub-sim-v1',
				capable: 'hub-sim-v1',
			},
			fallbacks: {
				cheap: ['hub-sim-v1'],
				standard: ['hub-sim-v1'],
				capable: ['hub-sim-v1'],
			},
		},
	},
	roleProfiles: {
		dispatcher: {
			role_type: 'dispatcher',
			model_tier: 'cheap',
			effort: 'low',
			read_only: true,
			strategy: 'fallback',
			backends: ['opencode-go', 'claude-sub'],
			models: [
				{ runtime: 'opencode', model: 'muse-ember-1.1-free' },
				{ runtime: 'opencode', model: 'subq-savant-1.4-free' },
				{ runtime: 'opencode', model: 'deepseek-v4.1-flash' },
				{ runtime: 'claude-code', model: 'claude-haiku-5-5' },
			],
			routing: {
				routes: ['ephemeral'],
				default_route: 'ephemeral',
				context_mode: 'minimal_handoff',
				ownership: 'review_only',
				artifact_mode: 'findings',
				can_nest: false,
				allowed_artifact_modes: ['none', 'findings'],
			},
			description: 'Selects a worker role, route, and tier for bounded work.',
		},
		scout: {
			role_type: 'scout',
			model_tier: 'cheap',
			effort: 'low',
			read_only: true,
			hedgeDelayMs: 4500,
			strategy: 'race',
			backends: ['opencode-go', 'claude-sub', 'antigravity'],
			models: [
				{ runtime: 'opencode', model: 'muse-ember-1.1-free' },
				{ runtime: 'opencode', model: 'subq-savant-1.4-free' },
				{ runtime: 'opencode', model: 'deepseek-v4.1-flash' },
				{ runtime: 'claude-code', model: 'claude-haiku-5-5' },
				{ runtime: 'antigravity', model: 'gemini-4-hydrogen', effort: 'low' },
			],
			routing: {
				routes: ['ephemeral'],
				default_route: 'ephemeral',
				context_mode: 'independent_review',
				ownership: 'review_only',
				artifact_mode: 'findings',
				can_nest: false,
				allowed_artifact_modes: ['none', 'findings'],
			},
			description: 'Fast local read-only search with semantic cache and hedged cross-harness race.',
		},
		researcher: {
			role_type: 'researcher',
			model_tier: 'cheap',
			effort: 'low',
			read_only: true,
			strategy: 'fallback',
			backends: ['opencode-go', 'claude-sub', 'antigravity'],
			models: [
				{ runtime: 'opencode', model: 'muse-ember-1.1-free' },
				{ runtime: 'opencode', model: 'subq-savant-1.4-free' },
				{ runtime: 'opencode', model: 'deepseek-v4.1-flash' },
				{ runtime: 'claude-code', model: 'claude-haiku-5-5' },
				{ runtime: 'antigravity', model: 'gemini-4-hydrogen', effort: 'low' },
			],
			routing: {
				routes: ['ephemeral', 'durable'],
				default_route: 'ephemeral',
				context_mode: 'independent_review',
				ownership: 'review_only',
				artifact_mode: 'findings',
				can_nest: false,
				allowed_artifact_modes: ['findings', 'review'],
			},
			description: 'External docs and prior art lookup returning compact findings.',
		},
		visual: {
			role_type: 'scout',
			model_tier: 'cheap',
			effort: 'low',
			read_only: true,
			strategy: 'fallback',
			capabilities: ['images'],
			backends: ['claude-sub', 'opencode-go', 'antigravity'],
			models: [
				{ runtime: 'claude-code', model: 'claude-haiku-5-5' },
				{ runtime: 'opencode', model: 'glm-5.3-flash' },
				{ runtime: 'opencode', model: 'gpt-6-luna', effort: 'low' },
				{ runtime: 'antigravity', model: 'gemini-4-hydrogen', effort: 'low' },
			],
			routing: {
				routes: ['ephemeral'],
				default_route: 'ephemeral',
				context_mode: 'independent_review',
				ownership: 'review_only',
				artifact_mode: 'findings',
				can_nest: false,
				allowed_artifact_modes: ['none', 'findings'],
			},
			description: 'Extracts media in isolated context so root never loads raw media files.',
		},
		juror: {
			role_type: 'juror',
			model_tier: 'cheap',
			effort: 'low',
			read_only: true,
			strategy: 'council',
			members: ['claude-sub', 'opencode-go', 'antigravity', 'pi'],
			synthesizer: ['antigravity', 'claude-sub', 'opencode-go'],
			models: [
				{ runtime: 'claude-code', model: 'claude-haiku-5-5' },
				{ runtime: 'opencode', model: 'glm-5.3-flash' },
				{ runtime: 'opencode', model: 'deepseek-v4.1-flash' },
				{ runtime: 'opencode', model: 'gpt-6-luna', effort: 'low' },
				{ runtime: 'antigravity', model: 'gemini-4-hydrogen', effort: 'low' },
			],
			routing: {
				routes: ['ephemeral'],
				default_route: 'ephemeral',
				context_mode: 'blind_eval',
				ownership: 'review_only',
				artifact_mode: 'review',
				can_nest: false,
				allowed_artifact_modes: ['review'],
			},
			description: 'PoLL disjoint-family blind scorer returning file/line evidence.',
		},
		implementer: {
			role_type: 'implementer',
			model_tier: 'standard',
			effort: 'medium',
			isolate: true,
			isolationMode: 'worktree',
			requireApproval: true,
			strategy: 'fallback',
			backends: ['claude-sub', 'antigravity', 'opencode-go', 'pi', 'copilot'],
			models: [
				{ runtime: 'claude-code', model: 'claude-sonnet-5-5' },
				{ runtime: 'antigravity', model: 'gemini-4-hydrogen' },
				{ runtime: 'opencode', model: 'muse-spark-1.3-contributor' },
				{ runtime: 'opencode', model: 'glm-5.4' },
				{ runtime: 'antigravity', model: 'claude-sonnet-5-5' },
			],
			routing: {
				routes: ['ephemeral', 'durable'],
				default_route: 'ephemeral',
				context_mode: 'decision_context',
				ownership: 'worker_owned',
				artifact_mode: 'implementation',
				can_nest: false,
				allowed_artifact_modes: ['implementation'],
			},
			description:
				'Isolated implementation in git worktree and OS sandbox with INPUT_REQUIRED approval gate.',
		},
		verifier: {
			role_type: 'verifier',
			model_tier: 'standard',
			effort: 'medium',
			read_only: true,
			strategy: 'fallback',
			backends: ['antigravity', 'claude-sub', 'opencode-go', 'copilot'],
			models: [
				{ runtime: 'antigravity', model: 'gemini-4-hydrogen' },
				{ runtime: 'claude-code', model: 'claude-sonnet-5-5' },
				{ runtime: 'opencode', model: 'muse-spark-1.3-contributor' },
				{ runtime: 'copilot', model: 'gpt-6.1-sol', effort: 'high' },
			],
			routing: {
				routes: ['ephemeral', 'durable'],
				default_route: 'ephemeral',
				context_mode: 'independent_review',
				ownership: 'review_only',
				artifact_mode: 'review',
				can_nest: false,
				allowed_artifact_modes: ['review'],
			},
			description:
				'Executes deterministic tests and repros read-only without modifying workspace files.',
		},
		designer: {
			role_type: 'designer',
			model_tier: 'standard',
			effort: 'medium',
			strategy: 'fallback',
			capabilities: ['images'],
			backends: ['antigravity', 'claude-sub', 'opencode-go'],
			models: [
				{ runtime: 'antigravity', model: 'gemini-4-hydrogen' },
				{ runtime: 'claude-code', model: 'claude-sonnet-5-5' },
				{ runtime: 'opencode', model: 'glm-5.4' },
				{ runtime: 'opencode', model: 'minimax-m4' },
			],
			routing: {
				routes: ['ephemeral'],
				default_route: 'ephemeral',
				context_mode: 'independent_review',
				ownership: 'review_only',
				artifact_mode: 'design',
				can_nest: false,
				allowed_artifact_modes: ['design'],
			},
			description: 'UI contract covering layout, typography, color, spacing, copy, and motion.',
		},
		orchestrator: {
			role_type: 'orchestrator',
			model_tier: 'capable',
			effort: 'medium',
			strategy: 'fallback',
			backends: ['antigravity', 'claude-sub', 'opencode-go'],
			models: [
				{ runtime: 'antigravity', model: 'gemini-4-hydrogen', effort: 'high' },
				{ runtime: 'claude-code', model: 'claude-sonnet-5-5', effort: 'medium' },
				{ runtime: 'antigravity', model: 'gemini-4-neon', effort: 'high' },
				{ runtime: 'claude-code', model: 'claude-opus-5-5', effort: 'medium' },
				{ runtime: 'opencode', model: 'muse-spark-1.3-contributor', effort: 'high' },
			],
			routing: {
				routes: ['durable'],
				default_route: 'durable',
				context_mode: 'decision_context',
				ownership: 'subtree_owned',
				artifact_mode: 'integration',
				can_nest: true,
				allowed_artifact_modes: ['plan', 'architecture', 'integration'],
			},
			description: 'Plans, spawns, and integrates one durable subtree up to maxDepth 5.',
		},
		planner: {
			role_type: 'planner',
			model_tier: 'capable',
			effort: 'high',
			strategy: 'fallback',
			backends: ['antigravity', 'claude-sub', 'copilot', 'opencode-go'],
			models: [
				{ runtime: 'antigravity', model: 'gemini-4-neon' },
				{ runtime: 'claude-code', model: 'claude-opus-5-5' },
				{ runtime: 'antigravity', model: 'gemini-4-carbon' },
				{ runtime: 'copilot', model: 'gpt-6.1-sol', effort: 'xhigh' },
			],
			routing: {
				routes: ['ephemeral', 'durable'],
				default_route: 'ephemeral',
				context_mode: 'decision_context',
				ownership: 'review_only',
				artifact_mode: 'plan',
				can_nest: false,
				allowed_artifact_modes: ['plan'],
			},
			description: 'Writes a structured plan in isolated context.',
		},
		architect: {
			role_type: 'architect',
			model_tier: 'capable',
			effort: 'high',
			strategy: 'fallback',
			backends: ['antigravity', 'claude-sub', 'pi', 'opencode-go', 'copilot'],
			models: [
				{ runtime: 'antigravity', model: 'gemini-4-neon' },
				{ runtime: 'claude-code', model: 'claude-opus-5-5' },
				{ runtime: 'antigravity', model: 'gemini-4-carbon' },
				{ runtime: 'pi', model: 'kimi-k3.1-pro' },
				{ runtime: 'opencode', model: 'grok-4.7' },
			],
			routing: {
				routes: ['ephemeral', 'durable'],
				default_route: 'ephemeral',
				context_mode: 'decision_context',
				ownership: 'review_only',
				artifact_mode: 'architecture',
				can_nest: false,
				allowed_artifact_modes: ['architecture'],
			},
			description: 'Complex debugging, architecture design, and cross-module boundary definition.',
		},
		reviewer: {
			role_type: 'reviewer',
			model_tier: 'capable',
			effort: 'high',
			read_only: true,
			strategy: 'council',
			members: ['antigravity', 'claude-sub', 'opencode-go', 'copilot'],
			synthesizer: ['copilot', 'antigravity', 'claude-sub', 'opencode-go'],
			models: [
				{ runtime: 'antigravity', model: 'gemini-4-neon' },
				{ runtime: 'claude-code', model: 'claude-opus-5-5' },
				{ runtime: 'antigravity', model: 'gemini-4-carbon' },
				{ runtime: 'opencode', model: 'grok-4.7' },
				{ runtime: 'copilot', model: 'gpt-6.1-sol', effort: 'xhigh' },
			],
			routing: {
				routes: ['ephemeral', 'durable'],
				default_route: 'ephemeral',
				context_mode: 'independent_review',
				ownership: 'review_only',
				artifact_mode: 'review',
				can_nest: false,
				allowed_artifact_modes: ['review'],
			},
			description: 'Independent cross-family multi-harness review panel with anonymized synthesis.',
		},
		challenger: {
			role_type: 'challenger',
			model_tier: 'capable',
			effort: 'high',
			read_only: true,
			strategy: 'fallback',
			backends: ['claude-sub', 'antigravity', 'opencode-go'],
			models: [
				{ runtime: 'claude-code', model: 'claude-opus-5-5' },
				{ runtime: 'antigravity', model: 'gemini-4-neon' },
				{ runtime: 'opencode', model: 'grok-4.7' },
				{ runtime: 'antigravity', model: 'gemini-4-carbon' },
			],
			routing: {
				routes: ['ephemeral', 'durable'],
				default_route: 'ephemeral',
				context_mode: 'independent_review',
				ownership: 'review_only',
				artifact_mode: 'review',
				can_nest: false,
				allowed_artifact_modes: ['review'],
			},
			description: 'Adversarial review attacking claims in isolated context.',
		},
		integrator: {
			role_type: 'integrator',
			model_tier: 'capable',
			effort: 'high',
			strategy: 'fallback',
			backends: ['antigravity', 'claude-sub', 'opencode-go'],
			models: [
				{ runtime: 'antigravity', model: 'gemini-4-neon' },
				{ runtime: 'claude-code', model: 'claude-opus-5-5' },
				{ runtime: 'opencode', model: 'muse-spark-1.3-contributor', effort: 'high' },
			],
			routing: {
				routes: ['ephemeral', 'durable'],
				default_route: 'ephemeral',
				context_mode: 'decision_context',
				ownership: 'worker_owned',
				artifact_mode: 'integration',
				can_nest: false,
				allowed_artifact_modes: ['integration'],
			},
			description: 'Combines worker results across subtrees and resolves integration checks.',
		},
		advisor: {
			role_type: 'advisor',
			model_tier: 'capable',
			effort: 'high',
			read_only: true,
			strategy: 'fallback',
			backends: ['claude-sub', 'antigravity', 'opencode-go'],
			models: [
				{ runtime: 'claude-code', model: 'claude-opus-5-5' },
				{ runtime: 'antigravity', model: 'gemini-4-neon' },
				{ runtime: 'antigravity', model: 'gemini-4-carbon' },
				{ runtime: 'opencode', model: 'grok-4.7' },
			],
			routing: {
				routes: ['ephemeral', 'durable'],
				default_route: 'ephemeral',
				context_mode: 'independent_review',
				ownership: 'review_only',
				artifact_mode: 'review',
				can_nest: false,
				allowed_artifact_modes: ['review'],
			},
			description: 'Read-only frontier consult providing options and one recommendation.',
		},
	},
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function cloneValue<T>(value: T): T {
	if (Array.isArray(value)) {
		return value.map((item) => cloneValue(item)) as unknown as T;
	}
	if (isPlainObject(value)) {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) {
			if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
			out[k] = cloneValue(v);
		}
		return out as T;
	}
	return value;
}

/**
 * Deterministic deep merge: recursively merges plain-object maps and replaces arrays wholesale.
 */
export function deepMergeOrchestration<T>(base: T, override: unknown): T {
	if (override === undefined) return cloneValue(base);
	if (Array.isArray(override)) return cloneValue(override) as unknown as T;
	if (isPlainObject(base) && isPlainObject(override)) {
		const result: Record<string, unknown> = {};
		for (const [key, baseVal] of Object.entries(base)) {
			if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
			if (Object.hasOwn(override, key) && override[key] !== undefined) {
				result[key] = deepMergeOrchestration(baseVal, override[key]);
			} else {
				result[key] = cloneValue(baseVal);
			}
		}
		for (const [key, val] of Object.entries(override)) {
			if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
			if (val === undefined || Object.hasOwn(base, key)) continue;
			result[key] = cloneValue(val);
		}
		return result as T;
	}
	return cloneValue(override) as T;
}

/**
 * Converts the typed catalog role profiles (ADR-0007 source of truth) into the
 * camelCase `RoleProfileConfig` shape consumed by the runner/store.
 * `config/agents.json` may carry per-profile operator overrides, merged over
 * this conversion by `loadConfig`; drift against the catalog fails closed via
 * `verifyHubConfigAlignment`.
 */
export function hubRoleProfilesFromCatalog(
	cfg: OrchestrationConfig = DEFAULT_ORCHESTRATION_CONFIG,
): Record<string, RoleProfileConfig> {
	const profiles: Record<string, RoleProfileConfig> = {};
	for (const [profileId, profile] of Object.entries(cfg.roleProfiles)) {
		profiles[profileId] = {
			strategy: profile.strategy ?? 'fallback',
			description: profile.description,
			backends: profile.backends,
			members: profile.members,
			synthesizer: profile.synthesizer,
			hedgeDelayMs: profile.hedgeDelayMs,
			isolate: profile.isolate,
			isolationMode: profile.isolationMode,
			requireApproval: profile.requireApproval,
			roleType: profile.role_type,
			modelTier: profile.model_tier,
			effort: profile.effort,
			readOnly: profile.read_only,
			capabilities: profile.capabilities,
			routing: profile.routing,
			models: profile.models,
		};
	}
	return profiles;
}

/**
 * Layer 1 Static Context Verifier: validates schema, catalog metadata, referential integrity,
 * capabilities, multi-family requirements, `can_nest` constraints, and non-empty fallback paths.
 */
export function verifyOrchestrationConfig(input: unknown): OrchestrationConfig {
	return OrchestrationConfigSchema.parse(input);
}

export interface HubConfigAlignmentIssue {
	path: string;
	message: string;
}

/**
 * Verifies that the operator-edited HubConfig (config/agents.json) agrees with the
 * authoritative TypeScript Model Catalog and role profiles. The catalog is the
 * source of truth for models and tiers; agents.json carries operator overrides
 * (backend wiring, quotas, sandbox) that must not silently drift from it.
 */
export function verifyHubConfigAlignment(
	cfgDoc: HubConfig,
	catalog: OrchestrationConfig = DEFAULT_ORCHESTRATION_CONFIG,
): HubConfigAlignmentIssue[] {
	const issues: HubConfigAlignmentIssue[] = [];
	for (const [roleId, profile] of Object.entries(cfgDoc.roleProfiles)) {
		const catalogProfile = catalog.roleProfiles[roleId];
		if (!catalogProfile) {
			issues.push({
				path: `roleProfiles.${roleId}`,
				message: `Role profile "${roleId}" does not exist in the TypeScript catalog.`,
			});
			continue;
		}
		if (profile.modelTier && profile.modelTier !== catalogProfile.model_tier) {
			issues.push({
				path: `roleProfiles.${roleId}.modelTier`,
				message: `Tier drift for "${roleId}": agents.json declares "${profile.modelTier}" but the catalog declares "${catalogProfile.model_tier}".`,
			});
		}
		for (const entry of profile.models ?? []) {
			const modelId = typeof entry === 'string' ? entry : entry.model;
			if (!catalog.catalog.models[modelId]) {
				issues.push({
					path: `roleProfiles.${roleId}.models`,
					message: `Model "${modelId}" in role "${roleId}" is not registered in the TypeScript catalog.`,
				});
			}
		}
		const referencedBackends = [
			...(profile.backends ?? []),
			...(profile.members ?? []),
			...(profile.synthesizer ?? []),
		];
		for (const backendId of referencedBackends) {
			if (!cfgDoc.backends[backendId]) {
				issues.push({
					path: `roleProfiles.${roleId}.backends`,
					message: `Backend "${backendId}" referenced by role "${roleId}" is not defined in agents.json backends.`,
				});
			}
		}
	}
	return issues;
}

export function safeVerifyOrchestrationConfig(
	input: unknown,
): { ok: true; config: OrchestrationConfig } | { ok: false; errors: string[] } {
	const res = OrchestrationConfigSchema.safeParse(input);
	if (res.success) {
		return { ok: true, config: res.data };
	}
	return {
		ok: false,
		errors: res.error.issues.map(
			(i) => `${i.path.length > 0 ? i.path.join('.') : '<root>'}: ${i.message}`,
		),
	};
}

export interface LoadOrchestrationConfigOptions {
	repoRoot?: string;
	homeDir?: string;
	overridePaths?: string[];
	bypassCache?: boolean;
}

interface CachedOrchestrationEntry {
	files: Array<{ path: string; mtimeMs: number | null }>;
	config: OrchestrationConfig;
}

const configCache = new Map<string, CachedOrchestrationEntry>();

export function clearOrchestrationConfigCache(): void {
	configCache.clear();
}

const MAX_OVERRIDE_FILE_BYTES = 256 * 1024;
const MAX_ALLOWED_DEPTH = 5;

interface OverrideCandidate {
	path: string;
	trusted: boolean;
}

function getOverrideCandidatePaths(options: LoadOrchestrationConfigOptions): OverrideCandidate[] {
	if (options.overridePaths) {
		return options.overridePaths.map((p) => {
			const resolved = resolve(p);
			return {
				path: resolved,
				trusted: !basename(resolved).startsWith('orchestration.local.'),
			};
		});
	}
	const home = resolve(options.homeDir ?? homedir());
	const repo = resolve(options.repoRoot ?? process.cwd());
	return [
		{ path: join(home, '.agents', 'orchestrating.local.json'), trusted: true },
		{ path: join(home, '.agents', 'orchestrating.local.yaml'), trusted: true },
		{ path: join(repo, '.agents', 'orchestration.local.json'), trusted: false },
		{ path: join(repo, '.agents', 'orchestration.local.yaml'), trusted: false },
	];
}

function getFileMtimeMs(filePath: string): number | null {
	try {
		return statSync(filePath).mtimeMs;
	} catch {
		return null;
	}
}

function parseOverrideFile(filePath: string): Record<string, unknown> {
	const st = statSync(filePath);
	if (st.size > MAX_OVERRIDE_FILE_BYTES) {
		throw new Error(
			`Orchestration override "${filePath}" exceeds maximum size of ${MAX_OVERRIDE_FILE_BYTES} bytes (${st.size} bytes).`,
		);
	}
	const raw = readFileSync(filePath, 'utf8');
	if (!raw.trim()) return {};
	const parsed: unknown = filePath.endsWith('.json') ? JSON.parse(raw) : YAML.parse(raw);
	if (!isPlainObject(parsed)) {
		throw new Error(`Invalid orchestration override in "${filePath}": expected an object map.`);
	}
	return parsed;
}

function assertTrustedRepoOverride(
	overrideObj: Record<string, unknown>,
	baseConfig: OrchestrationConfig,
	filePath: string,
): void {
	if (typeof overrideObj.max_depth === 'number' && overrideObj.max_depth > MAX_ALLOWED_DEPTH) {
		throw new Error(
			`Untrusted repo override "${filePath}" cannot raise max_depth above ${MAX_ALLOWED_DEPTH}.`,
		);
	}
	if (isPlainObject(overrideObj.prompts)) {
		if (overrideObj.prompts.roles !== undefined || overrideObj.prompts.model_groups !== undefined) {
			throw new Error(
				`Untrusted repo override "${filePath}" cannot override prompts.roles or prompts.model_groups.`,
			);
		}
	}
	if (isPlainObject(overrideObj.roleProfiles)) {
		for (const [profileId, patch] of Object.entries(overrideObj.roleProfiles)) {
			if (!isPlainObject(patch)) continue;
			const baseProfile = baseConfig.roleProfiles[profileId];
			if (!baseProfile) continue;
			if (baseProfile.read_only === true && patch.read_only === false) {
				throw new Error(
					`Untrusted repo override "${filePath}" cannot disable read_only on roleProfile "${profileId}".`,
				);
			}
			if (baseProfile.isolate === true && patch.isolate === false) {
				throw new Error(
					`Untrusted repo override "${filePath}" cannot disable isolate on roleProfile "${profileId}".`,
				);
			}
			if (baseProfile.requireApproval === true && patch.requireApproval === false) {
				throw new Error(
					`Untrusted repo override "${filePath}" cannot disable requireApproval on roleProfile "${profileId}".`,
				);
			}
		}
	}
}

/**
 * Loads `DEFAULT_ORCHESTRATION_CONFIG` merged with user and repo overrides in strict order:
 * `DEFAULT_ORCHESTRATION_CONFIG < ~/.agents/orchestrating.local.{json,yaml} < <repoRoot>/.agents/orchestration.local.{json,yaml}`.
 * Cached by exact file `mtimeMs` tuple.
 */
export function loadOrchestrationConfig(
	options: LoadOrchestrationConfigOptions = {},
): OrchestrationConfig {
	const candidates = getOverrideCandidatePaths(options);
	const cacheKey = candidates.map((c) => c.path).join('|');
	const currentStats = candidates.map((c) => ({
		path: c.path,
		trusted: c.trusted,
		mtimeMs: getFileMtimeMs(c.path),
	}));

	if (!options.bypassCache) {
		const cached = configCache.get(cacheKey);
		if (
			cached
			&& cached.files.length === currentStats.length
			&& cached.files.every(
				(f, idx) => f.path === currentStats[idx].path && f.mtimeMs === currentStats[idx].mtimeMs,
			)
		) {
			return cached.config;
		}
	}

	let merged: OrchestrationConfig = cloneValue(DEFAULT_ORCHESTRATION_CONFIG);
	for (const stat of currentStats) {
		if (stat.mtimeMs === null) continue;
		const overrideObj = parseOverrideFile(stat.path);
		if (!stat.trusted) {
			assertTrustedRepoOverride(overrideObj, merged, stat.path);
		}
		merged = deepMergeOrchestration(merged, overrideObj) as OrchestrationConfig;
	}

	const verified = verifyOrchestrationConfig(merged);
	configCache.set(cacheKey, {
		files: currentStats.map(({ path, mtimeMs }) => ({ path, mtimeMs })),
		config: verified,
	});
	return verified;
}

export interface RepoOrchestrationSummary {
	overriddenRoleProfiles: string[];
	overriddenRuntimes: string[];
	maxDepth?: number;
	defaultEffort?: string;
	highRiskTriggerCount?: number;
}

/**
 * Parses and validates a single repo-local orchestration override file
 * (`.agents/orchestration.local.{yaml,json}`) using untrusted-repo trust rules
 * without touching `~/.agents/`.
 */
export function validateRepoOrchestrationOverride(
	rawContent: string,
	filePath: string,
): { ok: true; summary: RepoOrchestrationSummary } | { ok: false; error: string } {
	const byteLength = Buffer.byteLength(rawContent, 'utf8');
	if (byteLength > MAX_OVERRIDE_FILE_BYTES) {
		return {
			ok: false,
			error: `Orchestration override "${filePath}" exceeds maximum size of ${MAX_OVERRIDE_FILE_BYTES} bytes (${byteLength} bytes).`,
		};
	}

	if (!rawContent.trim()) {
		return {
			ok: true,
			summary: {
				overriddenRoleProfiles: [],
				overriddenRuntimes: [],
			},
		};
	}

	let parsed: unknown;
	try {
		parsed = filePath.endsWith('.json') ? JSON.parse(rawContent) : YAML.parse(rawContent);
	} catch (err) {
		return {
			ok: false,
			error: `Failed to parse "${filePath}": ${toErrorMessage(err)}`,
		};
	}

	if (!isPlainObject(parsed)) {
		return {
			ok: false,
			error: `Invalid orchestration override in "${filePath}": expected an object map.`,
		};
	}

	try {
		assertTrustedRepoOverride(parsed, DEFAULT_ORCHESTRATION_CONFIG, filePath);
	} catch (err) {
		return {
			ok: false,
			error: toErrorMessage(err),
		};
	}

	const merged = deepMergeOrchestration(
		cloneValue(DEFAULT_ORCHESTRATION_CONFIG),
		parsed,
	) as OrchestrationConfig;
	const schemaCheck = safeVerifyOrchestrationConfig(merged);
	if (!schemaCheck.ok) {
		return {
			ok: false,
			error: `Schema validation failed for "${filePath}": ${schemaCheck.errors.slice(0, 3).join('; ')}`,
		};
	}

	const overriddenRoleProfiles = isPlainObject(parsed.roleProfiles)
		? Object.keys(parsed.roleProfiles).toSorted()
		: [];
	const overriddenRuntimes = isPlainObject(parsed.runtimes)
		? Object.keys(parsed.runtimes).toSorted()
		: [];

	return {
		ok: true,
		summary: {
			overriddenRoleProfiles,
			overriddenRuntimes,
			maxDepth: typeof parsed.max_depth === 'number' ? parsed.max_depth : undefined,
			defaultEffort:
				isPlainObject(parsed.effort) && typeof parsed.effort.default === 'string'
					? parsed.effort.default
					: undefined,
			highRiskTriggerCount: Array.isArray(parsed.high_risk_triggers)
				? schemaCheck.config.high_risk_triggers.length
				: undefined,
		},
	};
}

export type EffortResolutionSource =
	| 'task_override'
	| 'entry_effort'
	| 'by_model'
	| 'role_profile'
	| 'by_role_type'
	| 'by_tier'
	| 'default';

export interface ResolveEffortOptions {
	taskOverride?: EffortLevel;
	entryEffort?: EffortLevel;
	tierOverride?: ModelTier;
}

export interface ResolvedModelAndEffort {
	runtimeId: RuntimeId;
	roleProfileId: string;
	modelId: string;
	requestedEffort: EffortLevel;
	effort: EffortLevel;
	runtimeEffort: string;
	source: EffortResolutionSource;
	clamped: 'none' | 'down' | 'up-to-min';
	allowedEfforts: EffortLevel[];
}

function findEntryEffort(
	cfg: OrchestrationConfig,
	runtimeId: RuntimeId,
	profile: OrchestrationRoleProfile,
	modelId: string,
): EffortLevel | undefined {
	const exactMatch = profile.models.find((e) => {
		const s = normalizeCandidate(e);
		return s.model === modelId && s.runtime === runtimeId && s.effort !== undefined;
	});
	if (exactMatch) return normalizeCandidate(exactMatch).effort;

	const bareMatch = profile.models.find((e) => {
		const s = normalizeCandidate(e);
		return s.model === modelId && s.runtime === undefined && s.effort !== undefined;
	});
	if (bareMatch) return normalizeCandidate(bareMatch).effort;

	const runtimeFallbacks = cfg.runtimes[runtimeId]?.fallbacks[profile.model_tier] ?? [];
	const rtMatch = runtimeFallbacks.find((e) => {
		const s = normalizeCandidate(e);
		return s.model === modelId && s.effort !== undefined;
	});
	return rtMatch ? normalizeCandidate(rtMatch).effort : undefined;
}

/**
 * Pure 7-step deterministic effort resolver with downward clamping, upward floor clamping
 * (`clamped: 'up-to-min'`), and `runtime.effort_map` translation.
 */
export function resolveModelAndEffort(
	cfg: OrchestrationConfig,
	runtimeId: RuntimeId,
	roleProfileId: string,
	modelId: string,
	options: ResolveEffortOptions = {},
): ResolvedModelAndEffort {
	const modelMeta = cfg.catalog.models[modelId];
	if (!modelMeta) {
		throw new Error(`Unknown model "${modelId}" in orchestration catalog.`);
	}
	const profile = cfg.roleProfiles[roleProfileId];
	if (!profile) {
		throw new Error(`Unknown role profile "${roleProfileId}".`);
	}

	const entryEffort = options.entryEffort ?? findEntryEffort(cfg, runtimeId, profile, modelId);

	let requestedEffort: EffortLevel;
	let source: EffortResolutionSource;

	if (options.taskOverride !== undefined) {
		requestedEffort = options.taskOverride;
		source = 'task_override';
	} else if (entryEffort !== undefined) {
		requestedEffort = entryEffort;
		source = 'entry_effort';
	} else if (cfg.effort.by_model[modelId] !== undefined) {
		requestedEffort = cfg.effort.by_model[modelId];
		source = 'by_model';
	} else if (profile.effort !== undefined) {
		requestedEffort = profile.effort;
		source = 'role_profile';
	} else if (cfg.effort.by_role_type[profile.role_type] !== undefined) {
		requestedEffort = cfg.effort.by_role_type[profile.role_type] as EffortLevel;
		source = 'by_role_type';
	} else if (cfg.effort.by_tier[options.tierOverride ?? profile.model_tier] !== undefined) {
		requestedEffort = cfg.effort.by_tier[options.tierOverride ?? profile.model_tier] as EffortLevel;
		source = 'by_tier';
	} else {
		requestedEffort = cfg.effort.default;
		source = 'default';
	}

	const allowedSorted = [...new Set(modelMeta.allowedEfforts)].toSorted(
		(a, b) => EFFORT_LEVELS.indexOf(a) - EFFORT_LEVELS.indexOf(b),
	);
	if (allowedSorted.length === 0) {
		throw new Error(`Model "${modelId}" has no allowedEfforts configured.`);
	}
	const reqIdx = EFFORT_LEVELS.indexOf(requestedEffort);
	if (reqIdx === -1) {
		throw new Error(`Invalid effort level "${String(requestedEffort)}".`);
	}

	let effort: EffortLevel;
	let clamped: 'none' | 'down' | 'up-to-min';

	if (allowedSorted.includes(requestedEffort)) {
		effort = requestedEffort;
		clamped = 'none';
	} else {
		const belowOrEqual = allowedSorted.filter((e) => EFFORT_LEVELS.indexOf(e) <= reqIdx);
		if (belowOrEqual.length > 0) {
			effort = belowOrEqual[belowOrEqual.length - 1];
			clamped = 'down';
		} else {
			effort = allowedSorted[0];
			clamped = 'up-to-min';
		}
	}

	const runtimeEffort = cfg.runtimes[runtimeId]?.effort_map?.[effort] ?? effort;

	return {
		runtimeId,
		roleProfileId,
		modelId,
		requestedEffort,
		effort,
		runtimeEffort,
		source,
		clamped,
		allowedEfforts: allowedSorted,
	};
}

export type FallbackSkipReason =
	| 'simulator_disabled'
	| 'runtime_unhealthy'
	| 'unknown_model'
	| 'unsupported_runtime'
	| 'excluded_model'
	| 'excluded_family'
	| 'missing_capability'
	| 'not_in_live_catalog';

export interface FallbackCandidateResolved extends ResolvedModelAndEffort {
	family: string;
	stage: 'role_profile' | 'runtime_fallback' | 'cross_runtime';
	capabilities: string[];
}

export interface FallbackSkippedCandidate {
	runtimeId: RuntimeId;
	modelId: string;
	stage: 'role_profile' | 'runtime_fallback' | 'cross_runtime';
	reason: FallbackSkipReason;
	detail: string;
}

export interface NoValidModelEscalationPayload {
	reason: 'no_valid_model_available';
	roleProfileId: string;
	preferredRuntime: RuntimeId | null;
	requiredCapabilities: string[];
	message: string;
	options: string[];
	recommendation: string;
	rollbackNote: string;
}

export type FallbackChainResult =
	| {
			ok: true;
			selected: FallbackCandidateResolved;
			chain: FallbackCandidateResolved[];
			skipped: FallbackSkippedCandidate[];
	  }
	| {
			ok: false;
			escalation: NoValidModelEscalationPayload;
			chain: [];
			skipped: FallbackSkippedCandidate[];
	  };

export interface ResolveFallbackChainInput {
	roleProfileId: string;
	preferredRuntime?: RuntimeId;
	tierOverride?: ModelTier;
	taskEffortOverride?: EffortLevel;
	requiredCapabilities?: string[];
	liveCatalogs?: Partial<Record<RuntimeId, RuntimeCatalogSnapshot | string[]>>;
	excludeModels?: string[];
	excludeFamilies?: string[];
	unhealthyRuntimes?: RuntimeId[];
	allowSimulator?: boolean;
	strictRuntime?: boolean;
}

function matchesLiveCatalog(
	liveEntry: RuntimeCatalogSnapshot | string[] | undefined,
	modelId: string,
): boolean {
	if (liveEntry === undefined) return true;
	const available = Array.isArray(liveEntry) ? liveEntry : liveEntry.models;
	return available.some((item) => item === modelId || item.endsWith(`/${modelId}`));
}

function resolveEntryRuntime(cfg: OrchestrationConfig, spec: ModelCandidateSpec): RuntimeId {
	return (
		spec.runtime
		?? cfg.catalog.models[spec.model]?.supportedRuntimes.find((r) => r !== 'hub-simulator')
		?? 'opencode'
	);
}

/**
 * Pure Fallback Chain resolver walking `roleProfile.models -> runtime.fallbacks[tier] -> healthy cross-runtime fallback`.
 * Filters by `supportedRuntimes`, `capabilities`, optional `liveCatalogs`, `excludeModels`/`excludeFamilies`,
 * and `allowSimulator` (defaulting to `false`), failing closed with `no_valid_model_available`.
 */
export function resolveFallbackChain(
	cfg: OrchestrationConfig,
	input: ResolveFallbackChainInput,
): FallbackChainResult {
	const profile = cfg.roleProfiles[input.roleProfileId];
	if (!profile) {
		throw new Error(`Unknown role profile "${input.roleProfileId}".`);
	}

	const allowSimulator = input.allowSimulator === true;
	const excludedModels = new Set(input.excludeModels ?? []);
	const excludedFamilies = new Set(input.excludeFamilies ?? []);
	const unhealthyRuntimes = new Set(input.unhealthyRuntimes ?? []);
	const requiredCaps = [
		...new Set([...(profile.capabilities ?? []), ...(input.requiredCapabilities ?? [])]),
	];
	const effectiveTier = input.tierOverride ?? profile.model_tier;

	const candidates: Array<{
		runtimeId: RuntimeId;
		modelId: string;
		entryEffort?: EffortLevel;
		stage: 'role_profile' | 'runtime_fallback' | 'cross_runtime';
	}> = [];

	const pushRuntimeFallbacks = (rtId: RuntimeId, stage: 'runtime_fallback' | 'cross_runtime') => {
		const rtCfg = cfg.runtimes[rtId];
		if (!rtCfg) return;
		const fbEntries = rtCfg.fallbacks[effectiveTier] ?? [];
		for (const raw of fbEntries) {
			const spec = normalizeCandidate(raw);
			candidates.push({
				runtimeId: spec.runtime ?? rtId,
				modelId: spec.model,
				entryEffort: spec.effort,
				stage,
			});
		}
		const primaryTierModel = rtCfg.models[effectiveTier];
		if (primaryTierModel) {
			candidates.push({
				runtimeId: rtId,
				modelId: primaryTierModel,
				stage,
			});
		}
	};

	if (input.preferredRuntime) {
		const prefRt = input.preferredRuntime;
		// 1. roleProfile.models matching preferredRuntime (or unspecified runtime supporting preferredRuntime)
		for (const raw of profile.models) {
			const spec = normalizeCandidate(raw);
			const targetRt =
				spec.runtime
				?? (cfg.catalog.models[spec.model]?.supportedRuntimes.includes(prefRt)
					? prefRt
					: undefined);
			if (targetRt === prefRt) {
				candidates.push({
					runtimeId: prefRt,
					modelId: spec.model,
					entryEffort: spec.effort,
					stage: 'role_profile',
				});
			}
		}
		// 2. runtime.fallbacks[tier] for preferredRuntime
		pushRuntimeFallbacks(prefRt, 'runtime_fallback');

		// 3. Healthy cross-runtime fallback (remaining roleProfile.models + other healthy runtimes)
		if (!input.strictRuntime) {
			for (const raw of profile.models) {
				const spec = normalizeCandidate(raw);
				const fallbackRt = resolveEntryRuntime(cfg, spec);
				if (fallbackRt !== prefRt) {
					candidates.push({
						runtimeId: fallbackRt,
						modelId: spec.model,
						entryEffort: spec.effort,
						stage: 'cross_runtime',
					});
				}
			}
			for (const rtId of RUNTIME_IDS) {
				if (rtId === prefRt) continue;
				pushRuntimeFallbacks(rtId, 'cross_runtime');
			}
		}
	} else {
		// 1. roleProfile.models in declared order
		const touchedRuntimes = new Set<RuntimeId>();
		for (const raw of profile.models) {
			const spec = normalizeCandidate(raw);
			const targetRt = resolveEntryRuntime(cfg, spec);
			touchedRuntimes.add(targetRt);
			candidates.push({
				runtimeId: targetRt,
				modelId: spec.model,
				entryEffort: spec.effort,
				stage: 'role_profile',
			});
		}
		// 2. runtime.fallbacks[tier] for runtimes referenced by roleProfile
		for (const rtId of touchedRuntimes) {
			pushRuntimeFallbacks(rtId, 'runtime_fallback');
		}
		// 3. Healthy cross-runtime fallback
		if (!input.strictRuntime) {
			for (const rtId of RUNTIME_IDS) {
				if (!touchedRuntimes.has(rtId)) {
					pushRuntimeFallbacks(rtId, 'cross_runtime');
				}
			}
		}
	}

	const seenPairs = new Set<string>();
	const chain: FallbackCandidateResolved[] = [];
	const skipped: FallbackSkippedCandidate[] = [];

	for (const candidate of candidates) {
		const pairKey = `${candidate.runtimeId}::${candidate.modelId}`;
		if (seenPairs.has(pairKey)) continue;
		seenPairs.add(pairKey);

		if (candidate.runtimeId === 'hub-simulator' && !allowSimulator) {
			skipped.push({
				runtimeId: candidate.runtimeId,
				modelId: candidate.modelId,
				stage: candidate.stage,
				reason: 'simulator_disabled',
				detail: 'hub-simulator is disabled unless allowSimulator: true.',
			});
			continue;
		}

		const rtCfg = cfg.runtimes[candidate.runtimeId];
		if (
			!rtCfg
			|| rtCfg.enabled === false
			|| rtCfg.healthy === false
			|| unhealthyRuntimes.has(candidate.runtimeId)
		) {
			skipped.push({
				runtimeId: candidate.runtimeId,
				modelId: candidate.modelId,
				stage: candidate.stage,
				reason: 'runtime_unhealthy',
				detail: `Runtime "${candidate.runtimeId}" is disabled or unhealthy.`,
			});
			continue;
		}

		const modelMeta = cfg.catalog.models[candidate.modelId];
		if (!modelMeta) {
			skipped.push({
				runtimeId: candidate.runtimeId,
				modelId: candidate.modelId,
				stage: candidate.stage,
				reason: 'unknown_model',
				detail: `Model "${candidate.modelId}" is not registered in catalog.models.`,
			});
			continue;
		}

		if (!modelMeta.supportedRuntimes.includes(candidate.runtimeId)) {
			skipped.push({
				runtimeId: candidate.runtimeId,
				modelId: candidate.modelId,
				stage: candidate.stage,
				reason: 'unsupported_runtime',
				detail: `Model "${candidate.modelId}" does not support runtime "${candidate.runtimeId}".`,
			});
			continue;
		}

		if (excludedModels.has(candidate.modelId)) {
			skipped.push({
				runtimeId: candidate.runtimeId,
				modelId: candidate.modelId,
				stage: candidate.stage,
				reason: 'excluded_model',
				detail: `Model "${candidate.modelId}" is in excludeModels.`,
			});
			continue;
		}

		if (excludedFamilies.has(modelMeta.family)) {
			skipped.push({
				runtimeId: candidate.runtimeId,
				modelId: candidate.modelId,
				stage: candidate.stage,
				reason: 'excluded_family',
				detail: `Family "${modelMeta.family}" is in excludeFamilies.`,
			});
			continue;
		}

		const missingCap = requiredCaps.find((c) => !modelMeta.capabilities.includes(c));
		if (missingCap) {
			skipped.push({
				runtimeId: candidate.runtimeId,
				modelId: candidate.modelId,
				stage: candidate.stage,
				reason: 'missing_capability',
				detail: `Model "${candidate.modelId}" lacks required capability "${missingCap}".`,
			});
			continue;
		}

		const liveEntry = input.liveCatalogs?.[candidate.runtimeId];
		if (!matchesLiveCatalog(liveEntry, candidate.modelId)) {
			skipped.push({
				runtimeId: candidate.runtimeId,
				modelId: candidate.modelId,
				stage: candidate.stage,
				reason: 'not_in_live_catalog',
				detail: `Model "${candidate.modelId}" is absent from live catalog for "${candidate.runtimeId}".`,
			});
			continue;
		}

		const resolvedEffort = resolveModelAndEffort(
			cfg,
			candidate.runtimeId,
			input.roleProfileId,
			candidate.modelId,
			{
				taskOverride: input.taskEffortOverride,
				entryEffort: candidate.entryEffort,
				tierOverride: input.tierOverride,
			},
		);

		chain.push({
			...resolvedEffort,
			family: modelMeta.family,
			stage: candidate.stage,
			capabilities: [...modelMeta.capabilities],
		});
	}

	if (input.tierOverride) {
		const targetTier = input.tierOverride;
		chain.sort((a, b) => {
			const aMatch = cfg.catalog.models[a.modelId]?.tier === targetTier ? 0 : 1;
			const bMatch = cfg.catalog.models[b.modelId]?.tier === targetTier ? 0 : 1;
			return aMatch - bMatch;
		});
	}

	if (chain.length === 0) {
		return {
			ok: false,
			escalation: {
				reason: 'no_valid_model_available',
				roleProfileId: input.roleProfileId,
				preferredRuntime: input.preferredRuntime ?? null,
				requiredCapabilities: requiredCaps,
				message: `No valid model available for role profile "${input.roleProfileId}"${
					input.preferredRuntime ? ` (preferred runtime: "${input.preferredRuntime}")` : ''
				}.`,
				options: ['retry_with_relaxed_constraints', 'refresh_runtime_catalogs', 'abort'],
				recommendation:
					'Verify runtime CLI authentication/live catalogs or relax excluded models/families.',
				rollbackNote: 'No worker was dispatched and no workspace state was modified.',
			},
			chain: [],
			skipped,
		};
	}

	return {
		ok: true,
		selected: chain[0],
		chain,
		skipped,
	};
}
