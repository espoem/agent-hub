import assert from 'node:assert/strict';
import test from 'node:test';
import { judge, loadMetrics } from './metrics';

const metric = { means: '', unit: 'seconds', basis: 'target' } as const;

test('a value on the limit passes, the next one fails', () => {
	const metrics = [
		{ ...metric, id: 'low', limit: { max: 2 } },
		{ ...metric, id: 'high', limit: { min: 8 } },
	];
	assert.deepEqual(
		judge(metrics, { low: 2, high: 8 }).map((v) => v.pass),
		[true, true],
	);
	assert.deepEqual(
		judge(metrics, { low: 2.01, high: 7 }).map((v) => v.pass),
		[false, false],
	);
});

test('missing, too few and broken measurements fail', () => {
	const metrics = [{ ...metric, id: 'a', limit: { max: 9 }, minSamples: 2 }];
	const broken: Record<string, number[]>[] = [{}, { a: [1] }, { a: [] }, { a: [1, Number.NaN] }];
	for (const results of broken) assert.equal(judge(metrics, results)[0]?.pass, false);
	assert.equal(judge(metrics, { a: [1, 2] })[0]?.pass, true);
});

test('samples are judged by the 95th percentile', () => {
	const samples = Array.from({ length: 20 }, (_, i) => i + 1);
	assert.equal(judge([{ ...metric, id: 'a', limit: { max: 19 } }], { a: samples })[0]?.value, 19);
});

test('metric ids are unique', () => {
	const ids = loadMetrics().map((m) => m.id);
	assert.equal(new Set(ids).size, ids.length);
});
