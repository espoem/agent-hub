import { createHash } from 'node:crypto';
import { SpanKind, SpanStatusCode, TraceFlags } from '@opentelemetry/api';
import { JsonTraceSerializer } from '@opentelemetry/otlp-transformer';
import { resourceFromAttributes } from '@opentelemetry/resources';
import type { ChatTurn, HarnessId, MemoryEntry, QuotaCheck, UnifiedEvent } from './types';

// --- IDEA-01: Predictive Quota Exhaustion & Pre-Handoff Evaluator ---

export interface PreHandoffAssessment {
  agentId: string;
  used: number;
  max: number;
  utilization: number;
  threshold: number;
  shouldPreHandoff: boolean;
  exhausted: boolean;
  level: 'nominal' | 'pre-handoff' | 'exhausted';
}

export function evaluatePredictiveQuota(
  agentId: string,
  quota: QuotaCheck,
  threshold = 0.85,
): PreHandoffAssessment {
  const safeThreshold = Math.min(0.99, Math.max(0.5, threshold));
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
  };
}

// --- IDEA-06: Semantic Compaction for Cross-Harness Handoffs ---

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
          (m) => `- [${m.kind}${m.pinned ? '*' : ''}] ${compactSentence(m.title, 70)}: ${compactSentence(m.content, 95)}`,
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
    originalChars > 0 ? Math.max(0, Math.round(((originalChars - compactedChars) / originalChars) * 100)) : 0;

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

// --- IDEA-10: FinOps Budget Caps & Alarms ---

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

// --- IDEA-11: OpenTelemetry (OTLP/JSON) Trace Exporter via @opentelemetry/otlp-transformer ---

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

export function buildOtlpTraceExport(events: UnifiedEvent[], serviceName = 'local-agent-hub'): OtlpExportPayload {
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
