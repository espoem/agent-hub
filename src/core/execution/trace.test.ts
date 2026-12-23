import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { Observation, Run } from './run';
import { EXECUTION_DDL, insertRun } from './schema';
import { beginStep, endStep, recordError, traceJson, traceparent, traceText } from './trace';

const run: Run = {
	id: '11111111-2222-4333-8444-555555555555',
	taskId: 't',
	repo: '/r',
	cli: 'agy',
	state: 'queued',
	prompt: 'p',
	model: 'p/m',
	effort: 'low',
	baseCommit: 'a'.repeat(40),
	sessionId: null,
	attempt: 1,
	maxAttempts: 2,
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
const seen: Observation = {
	place: 'absent',
	agent: 'not_started',
	sessionPresent: false,
	exportAvailable: false,
	checkpointDue: false,
	tooSmall: false,
	wait: 'memory',
};

test('waiting is one row, a dead hub leaves an open step, and secrets do not reach the record', () => {
	const db = new DatabaseSync(':memory:');
	db.exec(EXECUTION_DDL);
	insertRun(db, run);
	for (let i = 0; i < 3; i++) beginStep(db, run, { do: 'wait', for: 'memory' }, seen);
	assert.equal(traceJson(db, run.id).steps.length, 1);
	assert.equal(traceJson(db, run.id).now, 'Waits until another run returns its memory.');
	const secret = `ghp_${'a1B2'.repeat(9)}`;
	endStep(db, run, beginStep(db, run, { do: 'open_place' }, seen), `failed with ${secret}`);
	assert.equal(typeof traceJson(db, run.id).steps[0]?.ms, 'number');
	beginStep(db, run, { do: 'open_place' }, seen);
	const text = traceText(db, run.id);
	assert.ok(!text.includes(secret));
	assert.match(text, /ERROR failed with/);
	assert.match(text, /open_place +not finished$/);
	assert.throws(() => db.exec("UPDATE steps SET error = 'x' WHERE seq = 2"), /history/);
	assert.match(traceparent(run.id, 1), /^00-11111111222243338444555555555555-[0-9a-f]{16}-01$/);
});

test('a VM whose state cannot be read is one row and needs a person', () => {
	const db = new DatabaseSync(':memory:');
	db.exec(EXECUTION_DDL);
	insertRun(db, run);
	for (let i = 0; i < 3; i++) recordError(db, run, 'observe', 'no answer');
	const { steps, now, needsUser } = traceJson(db, run.id);
	assert.deepEqual(
		[steps.length, needsUser, now],
		[1, true, 'The VM answers, but its state cannot be read. The hub keeps trying.'],
	);
});
