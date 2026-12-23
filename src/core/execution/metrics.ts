/**
 * Judges a build by numbers. Input: a JSON object { metricId: number | number[] }; samples are reduced to p95.
 * A missing measurement is a failure.
 */
import { readFileSync } from 'node:fs';

type Metric = {
	id: string;
	means: string;
	unit: 'count' | 'percent' | 'seconds' | 'megabytes';
	limit: { max: number } | { min: number };
	/** `invariant`: any other value is a bug. `measured`: the slowest sample seen plus the stated margin. `target`: chosen. */
	basis: 'invariant' | 'measured' | 'target';
	minSamples?: number;
};

export type Verdict = { id: string; value: number | null; limit: string; pass: boolean };

const p95 = (samples: number[]) =>
	samples.toSorted((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1] ?? Number.NaN;

export function judge(metrics: Metric[], results: Record<string, number | number[]>): Verdict[] {
	return metrics.map(({ id, limit, minSamples = 1 }) => {
		const raw = results[id];
		const samples = raw === undefined ? [] : [raw].flat();
		const value =
			samples.length >= minSamples && samples.every(Number.isFinite) ? p95(samples) : null;
		const pass = value !== null && ('max' in limit ? value <= limit.max : value >= limit.min);
		return { id, value, limit: 'max' in limit ? `<= ${limit.max}` : `>= ${limit.min}`, pass };
	});
}

export const loadMetrics = (): Metric[] =>
	JSON.parse(readFileSync('src/core/execution/metrics.json', 'utf8'));
