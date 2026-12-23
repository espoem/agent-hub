import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { decide, type Observation, type Run } from './run';

type Golden = {
	run: Run;
	seen: Observation;
	decisions: { when: string; run?: Partial<Run>; seen?: Partial<Observation>; then: unknown }[];
};
const golden: Golden = JSON.parse(readFileSync('src/core/execution/golden.json', 'utf8'));

for (const { when, run, seen, then } of golden.decisions)
	test(`decide: ${when}`, () =>
		assert.deepEqual(decide({ ...golden.run, ...run }, { ...golden.seen, ...seen }), then));
