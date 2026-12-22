import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
	DEFAULT_QUOTA_BANDS,
	evaluatePredictiveQuota,
	type QuotaBand,
	resolveQuotaBand,
	resolveQuotaBandThresholds,
	validateQuotaBandThresholds,
} from './finops';
import { HubStatusPayloadSchema } from './contextFirewall';
import { HubStore, loadConfig } from './store';
import type { HubConfig, QuotaCheck } from './types';

const tempDirs: string[] = [];
const temp = (prefix: string) => {
	const d = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(d);
	return d;
};
afterEach(() => {
	while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const q = (used: number, max: number): QuotaCheck => ({
	allowed: used < max,
	used,
	max,
	windowMinutes: 60,
});
const band = (used: number, max: number, previous: QuotaBand | null = null, breakerOpen = false) =>
	resolveQuotaBand({ quota: q(used, max), breakerOpen, previous }).band;

const unknown = (quota: QuotaCheck | null) =>
	resolveQuotaBand({ quota, breakerOpen: false, previous: null });

const bad = (over: Partial<typeof DEFAULT_QUOTA_BANDS>) => () =>
	validateQuotaBandThresholds({ ...DEFAULT_QUOTA_BANDS, ...over });

describe('quota bands', () => {
	it('puts each threshold in the higher band (lower bounds are inclusive)', () => {
		assert.equal(band(69, 100), 'GREEN');
		assert.equal(band(70, 100), 'YELLOW');
		assert.equal(band(84, 100), 'YELLOW');
		assert.equal(band(85, 100), 'ORANGE');
		assert.equal(band(99, 100), 'ORANGE');
		assert.equal(band(100, 100), 'RED');
		assert.equal(band(120, 100), 'RED');
		assert.equal(band(0, 100), 'GREEN');
	});

	it('never reports missing or unusable quota data as GREEN', () => {
		assert.deepEqual(unknown(null), {
			band: 'UNKNOWN',
			utilization: null,
			reason: 'no_quota_data',
		});
		assert.equal(unknown(q(5, 0)).band, 'UNKNOWN');
		assert.equal(unknown(q(Number.NaN, 10)).band, 'UNKNOWN');
		assert.equal(unknown(q(-1, 10)).band, 'UNKNOWN');
		assert.equal(evaluatePredictiveQuota('x', q(0, 0)).utilizationBand, 'UNKNOWN');
	});

	it('is RED while the breaker is open, whatever the utilization', () => {
		assert.deepEqual(resolveQuotaBand({ quota: q(1, 100), breakerOpen: true, previous: null }), {
			band: 'RED',
			utilization: 0.01,
			reason: 'breaker_open',
		});
		assert.equal(resolveQuotaBand({ quota: null, breakerOpen: true, previous: null }).band, 'RED');
	});

	it('steps up at once but steps down only below the lower bound minus the hysteresis', () => {
		assert.equal(band(86, 100, 'YELLOW'), 'ORANGE');
		assert.equal(band(84, 100, 'ORANGE'), 'ORANGE', 'just under 0.85 holds ORANGE');
		assert.equal(band(80, 100, 'ORANGE'), 'ORANGE', 'exactly 0.85 - 0.05 holds ORANGE');
		assert.equal(band(79, 100, 'ORANGE'), 'YELLOW');
		assert.equal(band(66, 100, 'YELLOW'), 'YELLOW');
		assert.equal(band(64, 100, 'YELLOW'), 'GREEN');
		assert.equal(band(10, 100, 'RED'), 'GREEN', 'a large drop skips bands');
		assert.equal(
			resolveQuotaBand({ quota: q(84, 100), breakerOpen: false, previous: 'ORANGE' }).reason,
			'hysteresis_hold',
		);
	});

	it('keeps the existing pre-handoff fields and adds the raw band', () => {
		const pre = evaluatePredictiveQuota('x', q(35, 40), 0.85);
		assert.deepEqual(
			[pre.level, pre.shouldPreHandoff, pre.utilizationBand],
			['pre-handoff', true, 'ORANGE'],
		);
		assert.equal(evaluatePredictiveQuota('x', q(10, 40)).utilizationBand, 'GREEN');
	});

	it('holds a band at its exact hysteresis edge despite floating-point error', () => {
		const t = { yellow: 0.6, orange: 0.8, red: 1, hysteresis: 0.1 };
		const at = (used: number, previous: QuotaBand) =>
			resolveQuotaBand({ quota: q(used, 100), breakerOpen: false, previous, thresholds: t }).band;
		assert.equal(at(70, 'ORANGE'), 'ORANGE', '0.8 - 0.1 is 0.7000000000000001 in binary');
		assert.equal(at(69, 'ORANGE'), 'YELLOW');
		assert.equal(band(65, 100, 'YELLOW'), 'YELLOW');
	});

	it('leaves RED as soon as the quota is no longer used up or the breaker closes', () => {
		assert.equal(band(100, 100, 'RED'), 'RED');
		assert.equal(band(99, 100, 'RED'), 'ORANGE', 'no hysteresis below red');
		assert.equal(band(96, 100, 'RED'), 'ORANGE', 'a closed breaker at 0.96 is ORANGE');
		// oscillating around red changes the band, and so the record, once per real crossing
		const seq = [99, 100, 99, 100].map((u) => band(u, 100, null));
		assert.deepEqual(seq, ['ORANGE', 'RED', 'ORANGE', 'RED']);
	});

	it('takes ORANGE from preHandoffThreshold unless orange is set', () => {
		assert.deepEqual(resolveQuotaBandThresholds({}, 0.85), DEFAULT_QUOTA_BANDS);
		assert.equal(resolveQuotaBandThresholds({}, 0.9).orange, 0.9);
		assert.equal(resolveQuotaBandThresholds({}, 0.9).yellow, 0.7);
		assert.equal(
			resolveQuotaBandThresholds({}, 0.3).orange,
			0.5,
			'clamped like the pre-handoff check',
		);
		const low = resolveQuotaBandThresholds({}, 0.6);
		assert.deepEqual([low.orange, low.yellow], [0.6, 0.494], 'default YELLOW keeps its proportion');
		assert.equal(resolveQuotaBandThresholds({ orange: 0.8 }, 0.9).orange, 0.8);
		assert.throws(() => resolveQuotaBandThresholds({ yellow: 0.7 }, 0.6), /yellow < orange/);
		assert.equal(resolveQuotaBandThresholds({}, 0.99).orange, 0.99, 'a narrow RED gap is fine');
		const pre = evaluatePredictiveQuota('x', q(9, 10), 0.9);
		const b = resolveQuotaBand({
			quota: q(9, 10),
			breakerOpen: false,
			previous: null,
			thresholds: resolveQuotaBandThresholds({}, 0.9),
		});
		assert.deepEqual(
			[pre.shouldPreHandoff, b.band],
			[true, 'ORANGE'],
			'band and pre-handoff agree',
		);
	});

	it('treats non-finite quota numbers as UNKNOWN, also in the pre-handoff assessment', () => {
		assert.equal(unknown(q(5, Number.POSITIVE_INFINITY)).band, 'UNKNOWN');
		const overflow = unknown(q(Number.MAX_VALUE, 0.1));
		assert.deepEqual([overflow.band, overflow.utilization], ['UNKNOWN', null]);
		assert.equal(
			evaluatePredictiveQuota('x', q(5, Number.POSITIVE_INFINITY)).utilizationBand,
			'UNKNOWN',
		);
		const edge = evaluatePredictiveQuota('x', q(8496, 10000));
		assert.deepEqual(
			[edge.level, edge.utilizationBand],
			['pre-handoff', 'ORANGE'],
			'band agrees with level',
		);
	});

	it('validates threshold order', () => {
		assert.deepEqual(validateQuotaBandThresholds(DEFAULT_QUOTA_BANDS), DEFAULT_QUOTA_BANDS);
		assert.throws(bad({ yellow: 0.9 }), /yellow < orange/);
		assert.throws(bad({ orange: 1 }), /orange < red/);
		assert.throws(bad({ red: 1.2 }), /red <= 1/);
		assert.throws(bad({ yellow: 0 }), /0 < yellow/);
		assert.throws(bad({ hysteresis: -0.1 }), /hysteresis/);
		assert.throws(bad({ hysteresis: 0.7 }), /narrowest band/);
		assert.throws(
			bad({ orange: 0.72 }),
			/narrowest band \(0\.0[0-9]*\)/,
			'a 0.05 margin is wider than a 0.02 band',
		);
		assert.doesNotThrow(bad({ hysteresis: 0 }));
		assert.throws(bad({ orange: Number.NaN }), /finite/);
	});

	it('loadConfig fails closed on unordered thresholds and fills defaults', () => {
		const dir = temp('ahub-bands-cfg-');
		const write = (defaults: Record<string, unknown>) => {
			const p = join(dir, `cfg-${Math.random().toString(36).slice(2)}.json`);
			writeFileSync(p, JSON.stringify({ backends: {}, defaults }), 'utf8');
			return p;
		};
		assert.throws(
			() => loadConfig(write({ quotaBands: { yellow: 0.9, orange: 0.8 } })),
			/quotaBands/,
		);
		assert.deepEqual(loadConfig(write({ quotaBands: { yellow: 0.6 } })).defaults.quotaBands, {
			...DEFAULT_QUOTA_BANDS,
			yellow: 0.6,
		});
		assert.deepEqual(loadConfig(write({})).defaults.quotaBands, DEFAULT_QUOTA_BANDS);
		const derived = loadConfig(write({ preHandoffThreshold: 0.9 })).defaults;
		assert.deepEqual([derived.preHandoffThreshold, derived.quotaBands?.orange], [0.9, 0.9]);
		assert.throws(() => loadConfig(write({ quotaBands: { yelow: 0.6 } })), /only the keys/);
		assert.throws(() => loadConfig(write({ quotaBands: 'bad' })), /only the keys/);
		assert.throws(() => loadConfig(write({ quotaBands: [0.7, 0.85, 1] })), /only the keys/);
	});
});

const cfgDoc = { defaults: { quotaBands: DEFAULT_QUOTA_BANDS } } as unknown as HubConfig;
const backend = { harness: 'opencode' as const, quota: { maxCalls: 10, windowMinutes: 60 } };
const rec = { record: true };
const calls = (s: HubStore, n: number) => {
	for (let i = 0; i < n; i++) s.recordTelemetry({ agentId: 'b1', status: 'ok', durationMs: 1 });
};
const bandEvents = (s: HubStore) =>
	s.db
		.prepare(
			"SELECT metadata_json FROM events WHERE event_type = 'quota.band_changed' AND agent_id = 'b1' ORDER BY id",
		)
		.all()
		.map((r) => JSON.parse((r as { metadata_json: string }).metadata_json).band as string);

describe('quota band recording', () => {
	it('records each band change once, holds through jitter, and keeps the chain valid', () => {
		const s = new HubStore(join(temp('ahub-bands-'), 'hub.sqlite'));
		assert.equal(s.assessQuotaBand('b1', backend, cfgDoc, rec).band, 'GREEN');
		assert.equal(
			s.assessQuotaBand('b1', backend, cfgDoc, rec).changed,
			false,
			'no event without a change',
		);
		calls(s, 7);
		assert.equal(s.assessQuotaBand('b1', backend, cfgDoc, rec).band, 'YELLOW');
		calls(s, 2);
		assert.equal(s.assessQuotaBand('b1', backend, cfgDoc, rec).band, 'ORANGE');
		s.db.exec(
			"DELETE FROM telemetry WHERE id = (SELECT MAX(id) FROM telemetry WHERE agent_id = 'b1')",
		);
		assert.equal(s.assessQuotaBand('b1', backend, cfgDoc, rec).band, 'ORANGE', '0.80 holds ORANGE');
		s.tripBreaker('b1');
		assert.equal(s.assessQuotaBand('b1', backend, cfgDoc, rec).band, 'RED');
		assert.deepEqual(bandEvents(s), ['GREEN', 'YELLOW', 'ORANGE', 'RED']);
		assert.equal(s.verifyEventChain().valid, true);
	});

	it('reads the previous band from the event log, so a restart does not re-record it', () => {
		const dbPath = join(temp('ahub-bands-reopen-'), 'hub.sqlite');
		const first = new HubStore(dbPath);
		calls(first, 9);
		assert.equal(first.assessQuotaBand('b1', backend, cfgDoc, rec).band, 'ORANGE');
		first.db.close();
		const second = new HubStore(dbPath);
		second.db.exec(
			"DELETE FROM telemetry WHERE id = (SELECT MAX(id) FROM telemetry WHERE agent_id = 'b1')",
		);
		const a = second.assessQuotaBand('b1', backend, cfgDoc, rec);
		assert.deepEqual([a.band, a.previous, a.changed], ['ORANGE', 'ORANGE', false]);
		assert.deepEqual(bandEvents(second), ['ORANGE']);
	});

	it('reports a backend without a quota as UNKNOWN in hub_status', () => {
		const s = new HubStore(join(temp('ahub-bands-status-'), 'hub.sqlite'));
		const doc = {
			defaults: { quotaBands: DEFAULT_QUOTA_BANDS, maxDepth: 3 },
			roleProfiles: {},
			backends: { b1: backend, b2: { harness: 'pi' } },
		} as unknown as HubConfig;
		const status = s.buildStructuredStatus(doc);
		HubStatusPayloadSchema.parse(status);
		assert.match(
			s.formatStatus(doc),
			/Quota bands[^]*- b1: GREEN 0%[^]*- b2: UNKNOWN \(no_quota_data\)/,
		);
		assert.deepEqual(bandEvents(s), [], 'status reads write no events');
		assert.deepEqual(
			status.quotaBands.map((b) => [b.agentId, b.band, b.reason]),
			[
				['b1', 'GREEN', 'utilization'],
				['b2', 'UNKNOWN', 'no_quota_data'],
			],
		);
	});

	it('records a change once when two store connections assess at the same time', () => {
		const dbPath = join(temp('ahub-bands-two-'), 'hub.sqlite');
		const a = new HubStore(dbPath);
		const b = new HubStore(dbPath);
		calls(a, 9);
		assert.equal(a.assessQuotaBand('b1', backend, cfgDoc, rec).changed, true);
		const second = b.assessQuotaBand('b1', backend, cfgDoc, rec);
		assert.deepEqual([second.band, second.changed], ['ORANGE', false]);
		calls(b, 1);
		b.tripBreaker('b1');
		assert.equal(
			a.assessQuotaBand('b1', backend, cfgDoc, rec).band,
			'RED',
			'reads fresh data in its transaction',
		);
		assert.deepEqual(bandEvents(a), ['ORANGE', 'RED']);
	});

	it('looks up the last band through an index', () => {
		const s = new HubStore(join(temp('ahub-bands-plan-'), 'hub.sqlite'));
		const plan = s.db
			.prepare(
				"EXPLAIN QUERY PLAN SELECT metadata_json FROM events WHERE event_type = 'quota.band_changed' AND agent_id = ? ORDER BY id DESC LIMIT 1",
			)
			.all('b1')
			.map((r) => String((r as { detail: string }).detail))
			.join(' ');
		assert.match(plan, /idx_events_type_agent/);
	});
});
