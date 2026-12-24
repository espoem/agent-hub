import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { Observation, Run } from './run';
import { EXECUTION_DDL, insertRun, type Saved } from './schema';
import { type Place, supervise } from './supervisor';
import { traceJson } from './trace';

const run: Run = {
	id: '11111111-2222-4333-8444-555555555555',
	taskId: 't',
	repo: '/r',
	cli: 'copilot',
	state: 'queued',
	prompt: 'p',
	model: 'p/m',
	effort: 'low',
	baseCommit: 'a'.repeat(40),
	sessionId: 's',
	attempt: 1,
	maxAttempts: 1,
	stop: null,
	savedAttempt: 0,
	exitCode: null,
	outOfMemory: false,
	memoryGiB: 1,
	obstacle: null,
	undecidedBlocks: 0,
	verifiedAttempt: 0,
	verifyPassed: null,
	failure: null,
};

/** A VM in memory whose methods fail as often as `failures` says. */
function fakePlace(failures: Partial<Record<keyof Place, number>>) {
	const seen: Observation = {
		place: 'absent',
		agent: 'not_started',
		sessionPresent: false,
		exportAvailable: false,
		checkpointDue: false,
		tooSmall: false,
		wait: null,
	};
	const step =
		<T>(name: keyof Place, change: Partial<Observation>, result: T) =>
		async (): Promise<T> => {
			const left = failures[name] ?? 0;
			failures[name] = left - 1;
			if (left > 0) throw new Error(`${name} failed`);
			Object.assign(seen, change);
			return result;
		};
	const saved: Saved = {
		commit: 'b'.repeat(40),
		exportSha256: 'c'.repeat(64),
		exitCode: 0,
		outOfMemory: false,
		timedOut: false,
		obstacle: null,
		output: '',
		blockedHosts: [],
	};
	const save = step('save', {}, saved);
	const place: Place = {
		observe: async () => ({ ...seen }),
		open: step('open', { place: 'ready' }, undefined),
		start: step('start', { place: 'ready' }, undefined),
		resize: step('resize', {}, undefined),
		reserveSession: step('reserveSession', {}, 's'),
		importSession: step('importSession', {}, undefined),
		startAgent: step('startAgent', { agent: 'alive', checkpointDue: true }, undefined),
		stopAgent: step('stopAgent', {}, ''),
		save: async (_run, measure) => {
			// The copy during work fails until its failures run out; then the agent ends.
			if ((failures.save ?? 0) <= 1) seen.agent = 'exited';
			return measure('fetch', save);
		},
		postponeCheckpoint: () => {},
		verify: step('verify', {}, 'passed'),
		close: step('close', { place: 'absent' }, undefined),
	};
	return place;
}

async function finish(failures: Parameters<typeof fakePlace>[0]) {
	const db = new DatabaseSync(':memory:');
	db.exec(EXECUTION_DDL);
	insertRun(db, run);
	const place = fakePlace(failures);
	const limits = { pollMs: 1, longPauseMs: 1, giveUpMs: 1 };
	let end = await supervise(db, place, run.id, undefined, undefined, limits);
	// A run that waits comes back later, as in the queue.
	while (end.state === 'queued')
		end = await supervise(db, place, run.id, undefined, undefined, limits);
	return { end, trace: traceJson(db, run.id, 100) };
}

test('a VM that cannot be made makes the run wait, not fail', async () => {
	const { end, trace } = await finish({ open: 7 });
	assert.equal(end.state, 'completed');
	assert.ok(trace.steps.some(({ action }) => action.do === 'wait' && action.for === 'no_vm'));
	assert.equal(trace.needsUser, false);
});

test('a computer that slept gives its VM the full time to answer again', async () => {
	const db = new DatabaseSync(':memory:');
	db.exec(EXECUTION_DDL);
	insertRun(db, run);
	const place = fakePlace({});
	const look = place.observe;
	let looks = 0;
	place.observe = async (of) => {
		const seen = await look(of);
		looks = seen.agent === 'alive' ? looks + 1 : 0;
		if (looks === 1) return { ...seen, checkpointDue: false };
		return looks > 1 && looks < 10 ? { ...seen, place: 'stopped', agent: 'not_started' } : seen;
	};
	// The pause after the first look is the sleep. It is longer than the time in which the hub gives up.
	const limits = { pollMs: 300, longPauseMs: 1, giveUpMs: 200 };
	const end = await supervise(db, place, run.id, undefined, undefined, limits);
	assert.equal(end.state, 'completed');
});

test('copies that fail during work do not stop a healthy agent', async () => {
	const { end, trace } = await finish({ save: 9 });
	assert.equal(end.state, 'completed');
	const saves = trace.steps.filter(({ action }) => ['save', 'checkpoint'].includes(action.do));
	assert.ok(saves.length > 1);
	for (const { parts } of saves) assert.deepEqual(Object.keys(parts ?? {}), ['fetch']);
});

test('a VM that cannot be removed is reported, and the result stays', async () => {
	const { end, trace } = await finish({ close: 99 });
	assert.equal(end.state, 'completed');
	assert.deepEqual(
		[trace.needsUser, trace.now],
		[true, 'Everything is saved, but its VM could not be removed.'],
	);
});
