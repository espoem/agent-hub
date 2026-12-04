import picomatch from 'picomatch';
import { z } from 'zod';
import type {
  AdaptiveAgentScore,
  HubConfig,
  QuotaCheck,
  RoleProfileConfig,
  RoutingPolicyDecision,
  RoutingPolicyRule,
  SandboxNetworkPolicy,
} from './types';

// --- IDEA-07: Routing Policy DSL ---

export const SandboxNetworkPolicySchema = z.object({
  mode: z.enum(['deny-all', 'localhost-only', 'allowlist', 'unrestricted']),
  allowedHosts: z
    .array(
      z
        .string()
        .trim()
        .regex(/^[a-z0-9.-]+$/i, 'Povolené domény smí obsahovat jen platný hostname.'),
    )
    .max(20)
    .optional(),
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
    name: 'Citlivé bezpečnostní a auth soubory',
    enabled: true,
    priority: 10,
    fileGlobs: ['**/auth/**', '**/security/**', '**/*secret*', '**/*token*'],
    promptPattern: '(auth|oauth|token|secret|security|sandbox)',
    targetRole: 'reviewer',
    isolate: true,
    requireApproval: true,
    runGate: true,
    sandbox: 'auto',
    networkPolicy: { mode: 'localhost-only' },
    reason: 'Změny v autentizaci a bezpečnosti vyžadují sandbox, Test & Lint gate a schválení patche.',
  },
  {
    id: 'policy-core-code',
    name: 'Jádro systému (src/core/**)',
    enabled: true,
    priority: 30,
    fileGlobs: ['src/core/**', 'src/transports/**', 'server.ts'],
    targetRole: 'implementer',
    isolate: true,
    requireApproval: true,
    runGate: true,
    sandbox: 'auto',
    networkPolicy: { mode: 'localhost-only' },
    reason: 'Zásahy do jádra probíhají v izolovaném git worktree s povinným lint/test gate.',
  },
  {
    id: 'policy-readonly-docs',
    name: 'Read-only průzkum a dokumentace',
    enabled: true,
    priority: 50,
    fileGlobs: ['**/*.md', 'docs/**'],
    promptPattern: '(shrň|zmapuj|vysvětli|najdi|audituj|overview)',
    targetRole: 'scout',
    isolate: false,
    requireApproval: false,
    runGate: false,
    sandbox: 'auto',
    networkPolicy: { mode: 'deny-all' },
    reason: 'Read-only dotazy směrujeme přes rychlou roli scout s nulovým síťovým přístupem v sandboxu.',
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
  const matches = prompt.match(/(?:^|[\s(`"'])([a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+\.[a-zA-Z0-9]+)(?=$|[\s)`"',.:;])/g);
  if (!matches) return [];
  return [...new Set(matches.map((m) => m.trim().replace(/^[(`"']+/, '')))];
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

  const ordered = [...rules]
    .filter((r) => r.enabled)
    .sort((a, b) => a.priority - b.priority);

  let matched: RoutingPolicyRule | null = null;
  for (const rule of ordered) {
    const fileMatch =
      rule.fileGlobs.length > 0 &&
      candidateFiles.some((filePath) =>
        rule.fileGlobs.some((glob) => picomatch.isMatch(filePath, glob, { dot: true })),
      );
    const promptMatch = safeRegexTest(rule.promptPattern, input.prompt);
    if (fileMatch || promptMatch) {
      matched = rule;
      break;
    }
  }

  const effectiveRole =
    input.requestedRole ||
    (matched?.targetRole && cfg.roleProfiles[matched.targetRole] ? matched.targetRole : baseRole);
  const effectiveRoleCfg = cfg.roleProfiles[effectiveRole] ?? roleCfg;

  const isolate = Boolean(
    input.explicitIsolate ?? matched?.isolate ?? effectiveRoleCfg?.isolate ?? false,
  );
  const requireApproval = Boolean(
    input.explicitRequireApproval ??
      matched?.requireApproval ??
      effectiveRoleCfg?.requireApproval ??
      false,
  );
  const runGate = Boolean(
    input.explicitRunGate ??
      matched?.runGate ??
      (isolate && (cfg.defaults.autoGateOnIsolate ?? true)),
  );
  const sandbox = input.explicitSandbox ?? matched?.sandbox ?? cfg.defaults.sandbox;
  const networkPolicy =
    input.explicitNetworkPolicy ??
    matched?.networkPolicy ??
    defaultNetworkPolicyForRole(effectiveRole, effectiveRoleCfg);

  const reasons: string[] = [];
  if (matched) {
    reasons.push(`Pravidlo "${matched.name}": ${matched.reason}`);
  } else {
    reasons.push(`Výchozí politika role "${effectiveRole}" (síť: ${networkPolicy.mode}).`);
  }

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
  };
}

// --- IDEA-12: Adaptive Fallback Ordering (EWMA Success + TTFT + Remaining Quota) ---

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
      ttfts.sort((a, b) => a - b);
      const mid = Math.floor(ttfts.length / 2);
      medianTtftMs =
        ttfts.length % 2 === 0 ? Math.round((ttfts[mid - 1] + ttfts[mid]) / 2) : ttfts[mid];
    }

    // Fast TTFT (<=200ms) -> ~1.0, slow TTFT (>=5000ms) -> ~0.15
    const ttftScore =
      medianTtftMs === null
        ? 0.72
        : Math.max(0.1, Math.min(1, 1 / (1 + medianTtftMs / 1500)));

    const quota = quotaMap.get(agentId);
    const quotaRemainingRatio =
      !quota || quota.max <= 0
        ? 1
        : Math.max(0, Math.min(1, (quota.max - quota.used) / quota.max));

    const composite = pinnedLast
      ? 0.01
      : Math.round((ewmaSuccessRate * 0.55 + ttftScore * 0.25 + quotaRemainingRatio * 0.2) * 1000) /
        1000;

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
  const sortedScores = [...scores].sort((a, b) => {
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

// --- IDEA-03: Deterministic Local Embedding Vectors for Hybrid FTS5 + Cosine Search ---

const EMBEDDING_DIM = 96;

function fnv1a32(str: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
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
  const norm = normalizeTextForVector(text);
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
