import { createHash } from 'node:crypto';
import { SpanKind, SpanStatusCode, TraceFlags } from '@opentelemetry/api';
import { JsonTraceSerializer } from '@opentelemetry/otlp-transformer';
import { resourceFromAttributes } from '@opentelemetry/resources';
import type { ChatTurn, HarnessId, MemoryEntry, QuotaCheck, UnifiedEvent } from './types';

// --- Predictive Quota Exhaustion & Pre-Handoff Evaluator ---

export interface PreHandoffAssessment {
	agentId: string;
	used: number;
	max: number;
	utilization: number;
	threshold: number;
	shouldPreHandoff: boolean;
	exhausted: boolean;
	level: 'nominal' | 'pre-handoff' | 'exhausted';
	/** Band from utilization alone (default thresholds, no breaker, no hysteresis); the reported band comes from resolveQuotaBand. */
	utilizationBand: QuotaBand;
}

/** The pre-handoff threshold as evaluatePredictiveQuota applies it (clamped to 0.5–0.99). */
export function effectivePreHandoffThreshold(threshold: number): number {
	return Math.min(0.99, Math.max(0.5, threshold));
}

export function evaluatePredictiveQuota(
	agentId: string,
	quota: QuotaCheck,
	threshold = 0.85,
): PreHandoffAssessment {
	const safeThreshold = effectivePreHandoffThreshold(threshold);
	if (!quota.max || quota.max <= 0) {
		return {
			agentId,
			used: quota.used,
			max: 0,
			utilization: 0,
			threshold: safeThreshold,
			shouldPreHandoff: false,
			exhausted: false,
			level: 'nominal',
			utilizationBand: 'UNKNOWN',
		};
	}
	const utilization = Math.round((quota.used / quota.max) * 1000) / 1000;
	const exhausted = quota.used >= quota.max;
	const shouldPreHandoff = !exhausted && utilization >= safeThreshold;
	return {
		agentId,
		used: quota.used,
		max: quota.max,
		utilization,
		threshold: safeThreshold,
		shouldPreHandoff,
		exhausted,
		level: exhausted ? 'exhausted' : shouldPreHandoff ? 'pre-handoff' : 'nominal',
		// the rounded ratio, so the band agrees with `level` at the 0.85 boundary
		utilizationBand:
			Number.isFinite(utilization) && Number.isFinite(quota.max) && quota.used >= 0
				? bandForUtilization(utilization, DEFAULT_QUOTA_BANDS)
				: 'UNKNOWN',
	};
}

// --- Quota Bands (GREEN / YELLOW / ORANGE / RED) ---

/**
 * UNKNOWN means the hub has no usable quota data for the backend (no quota configured, a
 * non-positive max, or a non-finite count). It is never reported as GREEN.
 */
export type QuotaBand = 'GREEN' | 'YELLOW' | 'ORANGE' | 'RED' | 'UNKNOWN';

export interface QuotaBandThresholds {
	/** Utilization at or above which the band is YELLOW. */
	yellow: number;
	/** Utilization at or above which the band is ORANGE. */
	orange: number;
	/** Utilization at or above which the band is RED (1 = quota exhausted). */
	red: number;
	/** How far utilization must fall below a band's lower bound before the band steps down. */
	hysteresis: number;
}

export const DEFAULT_QUOTA_BANDS: QuotaBandThresholds = {
	yellow: 0.7,
	orange: 0.85,
	red: 1,
	hysteresis: 0.05,
};

/** Absorbs rounding error in `lower bound - hysteresis`; far below one call in any real quota. */
const HYSTERESIS_EPSILON = 1e-9;

const BAND_RANK: Record<Exclude<QuotaBand, 'UNKNOWN'>, number> = {
	GREEN: 0,
	YELLOW: 1,
	ORANGE: 2,
	RED: 3,
};

/**
 * Throws unless all values are finite, 0 < yellow < orange < red <= 1, and 0 <= hysteresis is
 * narrower than the bands it holds (yellow and orange - yellow).
 */
export function validateQuotaBandThresholds(t: QuotaBandThresholds): QuotaBandThresholds {
	const values = [t.yellow, t.orange, t.red, t.hysteresis];
	if (!values.every((v) => typeof v === 'number' && Number.isFinite(v))) {
		throw new Error('quotaBands: yellow, orange, red and hysteresis must be finite numbers');
	}
	if (!(t.yellow > 0 && t.yellow < t.orange && t.orange < t.red && t.red <= 1)) {
		throw new Error(
			`quotaBands: expected 0 < yellow < orange < red <= 1, got yellow=${t.yellow} orange=${t.orange} red=${t.red}`,
		);
	}
	// a margin wider than a band would hold a higher band inside the next band down, skipping it
	// (RED is never held, so the RED gap does not limit it)
	const narrowest = Math.min(t.yellow, t.orange - t.yellow);
	if (!(t.hysteresis >= 0 && t.hysteresis < narrowest)) {
		throw new Error(
			`quotaBands: expected 0 <= hysteresis < the narrowest band (${narrowest}), got hysteresis=${t.hysteresis}`,
		);
	}
	return t;
}

/** Band for a utilization ratio; each lower bound is inclusive (0.85 exactly is ORANGE). */
function bandForUtilization(utilization: number, t: QuotaBandThresholds): QuotaBand {
	if (!Number.isFinite(utilization) || utilization < 0) return 'UNKNOWN';
	if (utilization >= t.red) return 'RED';
	if (utilization >= t.orange) return 'ORANGE';
	if (utilization >= t.yellow) return 'YELLOW';
	return 'GREEN';
}

/**
 * Thresholds from operator overrides. Without an explicit `orange`, ORANGE starts at the
 * pre-handoff threshold (as evaluatePredictiveQuota clamps it), so the band and the
 * `quota.pre_handoff` event agree. If that derived ORANGE leaves no room for the default
 * YELLOW, YELLOW keeps its default proportion to ORANGE (0.70 / 0.85); explicit values are
 * never adjusted. The result is validated.
 */
export function resolveQuotaBandThresholds(
	overrides: Partial<QuotaBandThresholds>,
	preHandoffThreshold: number,
): QuotaBandThresholds {
	const d = DEFAULT_QUOTA_BANDS;
	const orange = overrides.orange ?? effectivePreHandoffThreshold(preHandoffThreshold);
	const hysteresis = overrides.hysteresis ?? d.hysteresis;
	let yellow = overrides.yellow ?? d.yellow;
	if (
		overrides.yellow === undefined
		&& overrides.orange === undefined
		&& orange - yellow <= hysteresis
	) {
		yellow = Math.round(orange * (d.yellow / d.orange) * 1000) / 1000;
	}
	return validateQuotaBandThresholds({ yellow, orange, red: overrides.red ?? d.red, hysteresis });
}

function lowerBound(band: 'YELLOW' | 'ORANGE', t: QuotaBandThresholds): number {
	return band === 'ORANGE' ? t.orange : t.yellow;
}

export interface QuotaBandInput {
	quota: QuotaCheck | null;
	/** True while the backend's circuit breaker is OPEN; forces RED. */
	breakerOpen: boolean;
	/** The band last recorded for this backend, or null when none was recorded. */
	previous: QuotaBand | null;
	/** Must be validated with validateQuotaBandThresholds; defaults to DEFAULT_QUOTA_BANDS. */
	thresholds?: QuotaBandThresholds;
}

export interface QuotaBandAssessment {
	band: QuotaBand;
	/** used / max, or null when there is no usable quota data. */
	utilization: number | null;
	reason: 'breaker_open' | 'no_quota_data' | 'utilization' | 'hysteresis_hold';
}

/**
 * Resolves the band for one backend. A higher band applies at once. Leaving ORANGE or YELLOW
 * for a lower band needs utilization below that band's lower bound minus the hysteresis margin,
 * so the band does not flap around a threshold. RED lasts only while utilization is at or above
 * `red` or the breaker is open, and then drops straight to the band utilization gives. Missing
 * quota data is UNKNOWN.
 */
export function resolveQuotaBand(input: QuotaBandInput): QuotaBandAssessment {
	const t = input.thresholds ?? DEFAULT_QUOTA_BANDS;
	const q = input.quota;
	const ratio =
		q !== null && Number.isFinite(q.used) && q.used >= 0 && Number.isFinite(q.max) && q.max > 0
			? q.used / q.max
			: Number.NaN;
	const utilization = Number.isFinite(ratio) ? ratio : null;
	if (input.breakerOpen) return { band: 'RED', utilization, reason: 'breaker_open' };
	if (utilization === null) return { band: 'UNKNOWN', utilization, reason: 'no_quota_data' };
	const raw = bandForUtilization(utilization, t);
	const prev = input.previous;
	if (
		raw !== 'UNKNOWN'
		&& prev !== null
		&& prev !== 'UNKNOWN'
		&& prev !== 'GREEN'
		// RED is never held: it lasts only while the quota is used up or the breaker is open
		&& prev !== 'RED'
		&& BAND_RANK[raw] < BAND_RANK[prev]
		// tolerance for binary floating point: 0.8 - 0.1 is 0.7000000000000001
		&& utilization + HYSTERESIS_EPSILON >= lowerBound(prev, t) - t.hysteresis
	) {
		return { band: prev, utilization, reason: 'hysteresis_hold' };
	}
	return { band: raw, utilization, reason: 'utilization' };
}

// --- Semantic Compaction for Cross-Harness Handoffs ---

export interface CompactionResult {
	compactedEnvelope: string;
	originalChars: number;
	compactedChars: number;
	estimatedOriginalTokens: number;
	estimatedCompactedTokens: number;
	savedPercent: number;
	includedMemoryIds: string[];
}

export function estimateTokens(text: string): number {
	if (!text) return 0;
	return Math.max(1, Math.ceil(text.length / 4));
}

function compactSentence(text: string, maxLen: number): string {
	const clean = text.replace(/\s+/g, ' ').trim();
	if (clean.length <= maxLen) return clean;
	const firstBreak = clean.search(/[.!?]\s/);
	if (firstBreak > 24 && firstBreak < maxLen) {
		return clean.slice(0, firstBreak + 1);
	}
	return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

export function compactHandoffContext(input: {
	contextId: string;
	fromHarness: HarnessId;
	toHarness: HarnessId;
	reason: string;
	note?: string;
	memories: MemoryEntry[];
	turns: ChatTurn[];
	rawEnvelope: string;
}): CompactionResult {
	const pinnedOrConstraints = input.memories.filter(
		(m) => m.pinned || m.kind === 'constraint' || m.kind === 'decision',
	);
	const secondary = input.memories.filter((m) => !pinnedOrConstraints.includes(m)).slice(0, 2);
	const selectedMemories = [...pinnedOrConstraints.slice(0, 5), ...secondary];

	const goals = input.turns
		.filter((t) => t.role === 'user')
		.slice(-2)
		.map((t) => compactSentence(t.content, 110));
	const lastOutcome = input.turns
		.filter((t) => t.role === 'assistant')
		.slice(-1)
		.map((t) => compactSentence(t.content, 120))[0];

	const compactLines = [
		'=== COMPACTED HANDOFF CAPSULE (SEMANTIC) ===',
		`ctx=${input.contextId} | ${input.fromHarness} -> ${input.toHarness} | reason=${compactSentence(input.reason, 90)}`,
		input.note ? `note=${compactSentence(input.note, 110)}` : '',
		goals.length > 0 ? `goals: ${goals.join(' // ')}` : '',
		lastOutcome ? `last_state: ${lastOutcome}` : '',
		'key_memory:',
		...(selectedMemories.length > 0
			? selectedMemories.map(
					(m) =>
						`- [${m.kind}${m.pinned ? '*' : ''}] ${compactSentence(m.title, 70)}: ${compactSentence(m.content, 95)}`,
				)
			: ['- (empty)']),
		'=== END COMPACTED CAPSULE ===',
	].filter(Boolean);

	const compactedEnvelope = compactLines.join('\n');
	const originalChars = input.rawEnvelope.length;
	const compactedChars = compactedEnvelope.length;
	const estimatedOriginalTokens = estimateTokens(input.rawEnvelope);
	const estimatedCompactedTokens = estimateTokens(compactedEnvelope);
	const savedPercent =
		originalChars > 0
			? Math.max(0, Math.round(((originalChars - compactedChars) / originalChars) * 100))
			: 0;

	return {
		compactedEnvelope,
		originalChars,
		compactedChars,
		estimatedOriginalTokens,
		estimatedCompactedTokens,
		savedPercent,
		includedMemoryIds: selectedMemories.map((m) => m.id),
	};
}

// --- FinOps Budget Caps & Alarms ---

export interface FinOpsBudgetRecord {
	harness: HarnessId;
	dailyLimitUsd: number;
	weeklyLimitUsd: number;
	softWarnRatio: number;
	hardFallbackToFree: boolean;
	updatedAt: string;
}

export interface FinOpsBudgetStatus extends FinOpsBudgetRecord {
	dailySpentUsd: number;
	weeklySpentUsd: number;
	dailyCalls: number;
	weeklyCalls: number;
	dailyUtilization: number;
	weeklyUtilization: number;
	alarmState: 'ok' | 'soft-warning' | 'hard-cap';
}

export function evaluateBudgetStatus(
	budget: FinOpsBudgetRecord,
	dailySpentUsd: number,
	weeklySpentUsd: number,
	dailyCalls: number,
	weeklyCalls: number,
): FinOpsBudgetStatus {
	const dailyUtil = budget.dailyLimitUsd > 0 ? dailySpentUsd / budget.dailyLimitUsd : 0;
	const weeklyUtil = budget.weeklyLimitUsd > 0 ? weeklySpentUsd / budget.weeklyLimitUsd : 0;
	const peakUtil = Math.max(dailyUtil, weeklyUtil);
	const alarmState: FinOpsBudgetStatus['alarmState'] =
		peakUtil >= 1 ? 'hard-cap' : peakUtil >= budget.softWarnRatio ? 'soft-warning' : 'ok';

	return {
		...budget,
		dailySpentUsd: Math.round(dailySpentUsd * 1000) / 1000,
		weeklySpentUsd: Math.round(weeklySpentUsd * 1000) / 1000,
		dailyCalls,
		weeklyCalls,
		dailyUtilization: Math.round(dailyUtil * 1000) / 1000,
		weeklyUtilization: Math.round(weeklyUtil * 1000) / 1000,
		alarmState,
	};
}

// --- OpenTelemetry (OTLP/JSON) Trace Exporter via @opentelemetry/otlp-transformer ---

export interface OtlpExportPayload {
	resourceSpans: Array<{
		resource?: {
			attributes?: Array<{ key: string; value: Record<string, unknown> }>;
		};
		scopeSpans: Array<{
			scope?: { name: string; version?: string };
			spans: Array<{
				traceId: string;
				spanId: string;
				name: string;
				kind: number;
				startTimeUnixNano: string;
				endTimeUnixNano: string;
				status: { code: number; message?: string };
				attributes: Array<{ key: string; value: Record<string, unknown> }>;
			}>;
		}>;
	}>;
}

function toHexId(seed: string, length: number): string {
	const clean = seed.replace(/[^a-f0-9]/gi, '').toLowerCase();
	if (clean.length >= length) return clean.slice(0, length);
	return createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, length);
}

function msToHrTime(ms: number): [number, number] {
	const sec = Math.floor(ms / 1000);
	const ns = Math.round((ms - sec * 1000) * 1_000_000);
	return [sec, ns];
}

export function buildOtlpTraceExport(
	events: UnifiedEvent[],
	serviceName = 'local-agent-hub',
): OtlpExportPayload {
	const resource = resourceFromAttributes({
		'service.name': serviceName,
		'service.version': '2.1.0',
		'telemetry.sdk.language': 'nodejs',
		'process.runtime.version': process.version,
	});

	const readableSpans = events.map((evt) => {
		const endMs = Date.parse(evt.timestamp) || Date.now();
		const durMs = Math.max(1, evt.durationMs ?? 12);
		const startMs = Math.max(0, endMs - durMs);

		const attributes: Record<string, string | number> = {
			'agent_hub.harness': evt.harness,
			'agent_hub.event_type': evt.eventType,
			'agent_hub.severity': evt.severity,
			'agent_hub.message': evt.message.slice(0, 240),
		};
		if (evt.agentId) attributes['agent_hub.agent_id'] = evt.agentId;
		if (evt.contextId) attributes['agent_hub.context_id'] = evt.contextId;
		if (evt.taskId) attributes['agent_hub.task_id'] = evt.taskId;
		if (evt.durationMs != null) attributes['agent_hub.duration_ms'] = evt.durationMs;

		const traceId = toHexId(evt.traceId || `trace${evt.id}`, 32);
		const spanId = toHexId(`span${evt.id}${evt.traceId}`, 16);

		return {
			name: evt.eventType,
			kind: SpanKind.INTERNAL,
			spanContext: () => ({
				traceId,
				spanId,
				traceFlags: TraceFlags.SAMPLED,
			}),
			startTime: msToHrTime(startMs),
			endTime: msToHrTime(endMs),
			duration: msToHrTime(durMs),
			status:
				evt.severity === 'error'
					? { code: SpanStatusCode.ERROR, message: evt.message.slice(0, 120) }
					: { code: SpanStatusCode.OK },
			attributes,
			links: [],
			events: [],
			ended: true,
			resource,
			instrumentationScope: { name: 'agent-hub.unified-events', version: '2.1.0' },
			droppedAttributesCount: 0,
			droppedEventsCount: 0,
			droppedLinksCount: 0,
		};
	});

	const bytes = JsonTraceSerializer.serializeRequest(
		readableSpans as unknown as Parameters<typeof JsonTraceSerializer.serializeRequest>[0],
	);
	if (!bytes) {
		return { resourceSpans: [] };
	}
	return JSON.parse(Buffer.from(bytes).toString('utf8')) as OtlpExportPayload;
}
