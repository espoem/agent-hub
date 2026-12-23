import assert from 'node:assert/strict';
import test from 'node:test';
import { type Host, waitFor } from './admission';
import { AGENT_CLIS, type Run } from './run';

const run = { id: 'new', cli: 'agy', memoryGiB: 2 } as Run;
const host = (change: Partial<Host['harness']['agy']> = {}, open: Host['open'] = []): Host => {
	const ready: Host['harness']['agy'] = {
		installed: true,
		unattendedAllowed: true,
		maxOpen: 1,
		obstacle: null,
	};
	const harness = Object.fromEntries(AGENT_CLIS.map((cli) => [cli, ready])) as Host['harness'];
	return { budgetGiB: 4, open, harness: { ...harness, agy: { ...ready, ...change } } };
};

test('a run waits for exactly what is missing', () => {
	assert.equal(waitFor(run, host()), null);
	assert.equal(waitFor(run, host({ installed: false })), 'harness_missing');
	assert.equal(waitFor(run, host({ obstacle: 'login' })), 'login');
	assert.equal(waitFor(run, host({ unattendedAllowed: false })), 'consent');
	assert.equal(waitFor(run, host({}, [{ id: 'x', cli: 'agy', memoryGiB: 1 }])), 'harness_busy');
	assert.equal(waitFor(run, host({}, [{ id: 'x', cli: 'pi', memoryGiB: 4 }])), 'memory');
});

test('a run is not blocked by itself, and one larger than the budget runs alone', () => {
	assert.equal(waitFor(run, host({}, [run])), null);
	assert.equal(waitFor({ ...run, memoryGiB: 8 }, host()), null);
});
