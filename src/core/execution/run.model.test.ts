/**
 * Exhaustive check of `decide` against a simulated place. Every interleaving of hub steps with
 * crashes of the hub, the VM and the agent, deletion of the VM, cancel and timeout is explored.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { explain } from './explain';
import {
	type Action,
	decide,
	isTerminal,
	nextAttempt,
	nextSize,
	type Observation,
	type Run,
	RUN_STATES,
	RunSchema,
	TRANSITIONS,
} from './run';
import { EXECUTION_DDL, insertRun, updateRun } from './schema';

type World = {
	vm: 'absent' | 'unprepared' | 'stopped' | 'ready';
	/** Attempt whose exclusive start marker exists in the VM, 0 = none. */
	marker: number;
	agent: 'none' | 'alive' | 'ended';
	exit: number | null;
	/** The kernel ended the agent for lack of memory. */
	oom: boolean;
	/** Never got to work, for example without quota. */
	obstacle: boolean;
	/** Sessions that exist only as an export nobody can read. */
	unreadable: boolean;
	vmGiB: number;
	/** Something the host lacks, such as memory or a login. */
	hostBusy: boolean;
	/** Units of agent progress, and which of them reached which copy. */
	vmWork: number;
	vmSession: number;
	hostWork: number;
	hostSession: number;
	broken: boolean;
	/** A power loss emptied the session file at least once. */
	sessionLost: boolean;
	checkpointDue: boolean;
	starts: string;
};
type State = { run: Run; world: World; faults: number };

const FAULT_BUDGET = 3;
const fresh = (cli: 'opencode' | 'agy'): State => ({
	run: {
		id: '11111111-2222-4333-8444-555555555555',
		taskId: 't',
		repo: '/r',
		cli,
		state: 'queued',
		prompt: 'p',
		model: 'p/m',
		effort: 'low',
		baseCommit: 'a'.repeat(40),
		sessionId: cli === 'agy' ? null : 's',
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
	},
	world: {
		vm: 'absent',
		marker: 0,
		agent: 'none',
		exit: null,
		oom: false,
		obstacle: false,
		unreadable: false,
		vmGiB: 0,
		hostBusy: true,
		vmWork: 0,
		vmSession: 0,
		hostWork: 0,
		hostSession: 0,
		broken: false,
		sessionLost: false,
		checkpointDue: false,
		starts: '',
	},
	faults: FAULT_BUDGET,
});

const observe = ({ run, world }: State): Observation => ({
	place: world.broken ? 'unusable' : world.vm,
	agent:
		world.marker < run.attempt
			? 'not_started'
			: world.agent === 'alive'
				? 'alive'
				: world.exit === null
					? 'lost'
					: 'exited',
	sessionPresent: world.vm === 'ready' && world.vmSession > 0,
	exportAvailable: world.hostSession > 0,
	checkpointDue: world.checkpointDue,
	tooSmall: world.vm === 'ready' && world.vmGiB < run.memoryGiB,
	wait: world.hostBusy ? 'memory' : null,
});

/** Side effect and database write of one action, as separate steps so a hub crash can fall between. */
function perform(s: State, action: Action): State[] {
	const n = structuredClone(s);
	const { run, world: w } = n;
	const only = [n];
	// A VM that does not answer can still be deleted from outside, but nothing else works.
	if (w.broken && !['settle', 'next_attempt', 'ask', 'close_place'].includes(action.do)) return [];
	switch (action.do) {
		case 'none':
		case 'wait':
			return [];
		case 'open_place':
			// First the VM, then its setup.
			w.vm = w.vm === 'absent' ? 'unprepared' : 'ready';
			w.vmGiB = run.memoryGiB;
			Object.assign(w, { marker: 0, agent: 'none', exit: null });
			w.vmWork = w.hostWork;
			w.vmSession = 0;
			return only;
		case 'start_place':
			w.vm = 'ready';
			return only;
		case 'resize_place':
			assert.notEqual(w.agent, 'alive', 'VM restarted under a working agent');
			Object.assign(w, { vmGiB: run.memoryGiB, vm: 'stopped' });
			return only;
		case 'reserve_session': {
			// The conversation, its copy on the host, then the database.
			w.vmSession = Math.max(w.vmSession, 1);
			const copied = structuredClone(n);
			copied.world.hostSession = Math.max(w.hostSession, 1);
			const written = structuredClone(copied);
			written.run.sessionId = 's';
			return [n, copied, written];
		}
		case 'import_session':
			assert.equal(w.vmSession, 0, 'import into a VM that already has a session');
			if (n.faults > 0) {
				// The export turns out to be useless and is put aside.
				const useless = structuredClone(n);
				useless.faults -= 1;
				Object.assign(useless.world, { hostSession: 0, unreadable: true });
				w.vmSession = w.hostSession;
				return [n, useless];
			}
			w.vmSession = w.hostSession;
			return only;
		case 'start_agent': {
			assert.equal(action.resume, w.vmSession > 0);
			assert.ok(run.sessionId !== null, 'started without a session id');
			assert.ok(run.cli !== 'agy' || action.resume, 'agy continues only its own conversations');
			assert.ok(w.vmGiB >= run.memoryGiB, 'started in a VM that is too small');
			assert.ok(action.resume || w.hostSession === 0, 'fresh start although a session is saved');
			// First the database, then the start; the start marker makes a repeated start harmless.
			if (run.state !== 'active') {
				run.state = 'active';
				return only;
			}
			if (w.marker < run.attempt) {
				Object.assign(w, {
					marker: run.attempt,
					agent: 'alive',
					exit: null,
					oom: false,
					obstacle: false,
				});
				w.starts += run.attempt;
				w.vmSession += 1;
			}
			return only;
		}
		case 'stop_agent':
			w.agent = 'ended';
			w.exit = null;
			return only;
		case 'checkpoint':
		case 'save': {
			// The copy is complete before the database says so.
			const copied = structuredClone(n);
			copied.world.hostWork = w.vmWork;
			if (w.vmSession > 0) copied.world.hostSession = w.vmSession;
			copied.world.checkpointDue = false;
			const written = structuredClone(copied);
			if (action.do === 'save') {
				Object.assign(written.run, {
					savedAttempt: run.attempt,
					exitCode: w.exit,
					outOfMemory: w.oom,
					obstacle: w.obstacle ? 'quota' : null,
				});
				if (w.obstacle) written.world.hostBusy = true;
				if (w.exit === null || w.obstacle || n.faults === 0) return [copied, written];
				const blocked = structuredClone(written);
				blocked.faults -= 1;
				blocked.run.undecidedBlocks = 1;
				return [copied, written, blocked];
			}
			return [copied];
		}
		case 'verify':
			assert.ok(w.vmGiB >= run.memoryGiB, 'checked in a VM that is too small');
			return [true, false, n.faults > 0 ? nextSize(run.memoryGiB) : undefined].flatMap(
				(verdict) => {
					if (verdict === undefined) return [];
					const v = structuredClone(n);
					if (typeof verdict === 'number') {
						v.faults -= 1;
						v.run.memoryGiB = verdict;
					} else Object.assign(v.run, { verifiedAttempt: run.attempt, verifyPassed: verdict });
					return v;
				},
			);
		case 'next_attempt':
			n.run = nextAttempt(run);
			return only;
		case 'ask':
			run.state = 'needs_input';
			return only;
		case 'settle':
			run.state = action.state;
			run.failure = action.state === 'failed' ? action.failure : null;
			// The hub counts failures anew after each success, so it looks at the VM again.
			w.broken = false;
			return only;
		case 'close_place':
			assert.ok(
				isTerminal(run.state)
					|| run.state === 'needs_input'
					|| (run.state === 'queued' && w.agent !== 'alive' && w.marker < run.attempt),
				'VM removed under an attempt',
			);
			assert.ok(
				// Without an id nothing has started, so the VM holds at most an empty reservation.
				w.vmWork <= w.hostWork
					&& (w.vmSession <= w.hostSession || (run.sessionId === null && w.starts === '')),
				`VM removed with unsaved work or session ${JSON.stringify(s)}`,
			);
			Object.assign(w, {
				vm: 'absent',
				marker: 0,
				agent: 'none',
				exit: null,
				vmWork: 0,
				vmSession: 0,
			});
			return only;
	}
}

/** Everything that can happen without the hub: agent progress, the user, and faults. */
function environment(s: State): State[] {
	const out: State[] = [];
	const add = (change: (n: State) => void) => {
		const n = structuredClone(s);
		change(n);
		out.push(n);
	};
	const { run, world: w } = s;
	if (w.agent === 'alive') {
		if (w.vmWork < run.attempt) add((n) => void (n.world.vmWork += 1));
		if (!w.checkpointDue) add((n) => void (n.world.checkpointDue = true));
		for (const exit of [0, 1]) add((n) => void Object.assign(n.world, { agent: 'ended', exit }));
		add((n) => void Object.assign(n.world, { agent: 'ended', exit: null, oom: true }));
		if (s.faults > 0)
			add((n) => {
				n.faults -= 1;
				Object.assign(n.world, { agent: 'ended', exit: 1, obstacle: true });
			});
	}
	if (w.hostBusy) add((n) => void (n.world.hostBusy = false));
	// Another run took the memory.
	else if (s.faults > 0)
		add((n) => {
			n.faults -= 1;
			n.world.hostBusy = true;
		});
	// The answer may come before the VM of the attempt is removed.
	if (run.state === 'needs_input' && run.stop === null) {
		add((n) => void (n.run = nextAttempt(run)));
		add((n) => void Object.assign(n.run, { state: 'failed', failure: 'input_denied' }));
	}
	if (s.faults > 0) {
		const fault = (change: (n: State) => void) =>
			add((n) => {
				n.faults -= 1;
				change(n);
			});
		if (run.stop === null && !isTerminal(run.state)) {
			fault((n) => void (n.run.stop = 'cancel'));
			fault((n) => void (n.run.stop = 'timeout'));
		}
		if (w.agent === 'alive')
			fault((n) => void Object.assign(n.world, { agent: 'ended', exit: null }));
		if (w.vm === 'ready')
			fault((n) => {
				n.world.vm = 'stopped';
				if (w.agent === 'alive') Object.assign(n.world, { agent: 'ended', exit: null });
			});
		// The power loss also empties the session file that Linux had not written yet.
		if (w.vm === 'ready' && w.vmSession > 0)
			fault((n) => {
				Object.assign(n.world, { vm: 'stopped', vmSession: 0, sessionLost: true });
				if (w.agent === 'alive') Object.assign(n.world, { agent: 'ended', exit: null });
			});
		if (w.vm !== 'absent' && !w.broken) fault((n) => void (n.world.broken = true));
		if (w.vm !== 'absent')
			fault((n) => {
				Object.assign(n.world, { vm: 'absent', marker: 0, agent: 'none', exit: null, oom: false });
				Object.assign(n.world, { vmWork: 0, vmSession: 0 });
			});
	}
	return out;
}

function explore(cli: 'opencode' | 'agy') {
	const key = (s: State) => JSON.stringify(s);
	const start = fresh(cli);
	const seen = new Map<string, State>([[key(start), start]]);
	const hubNext = new Map<string, string[]>();
	const queue = [start];
	for (let s = queue.pop(); s; s = queue.pop()) {
		const action = decide(s.run, observe(s));
		const hub = perform(s, action);
		hubNext.set(key(s), hub.map(key));
		for (const n of [...hub, ...environment(s)]) {
			RunSchema.parse(n.run);
			if (isTerminal(s.run.state)) assert.deepEqual(n.run, s.run, 'terminal run changed');
			assert.ok(
				new Set(n.world.starts).size === n.world.starts.length
					|| n.world.vm !== s.world.vm
					|| n.world.starts === s.world.starts,
				`attempt started twice: ${n.world.starts}`,
			);
			if (n.world.agent === 'alive')
				assert.equal(n.run.state === 'queued', false, 'agent runs before the hub wrote it down');
			if (!seen.has(key(n))) {
				seen.set(key(n), n);
				queue.push(n);
			}
		}
	}
	return { seen, hubNext };
}

const explored = { opencode: explore('opencode'), agy: explore('agy') };
for (const [cli, { seen, hubNext }] of Object.entries(explored)) {
	test(`${cli}: no interleaving loses saved work, starts twice, or leaves a terminal state`, () => {
		const reached = new Set<string>([...seen.values()].map(({ run }) => run.failure ?? run.state));
		assert.deepEqual(
			[
				'completed',
				'canceled',
				'timeout',
				'agent_error',
				'attempts_exhausted',
				'verify_failed',
				'input_denied',
				'place_unavailable',
				...(cli === 'agy' ? ['session_lost'] : []),
			].filter((x) => !reached.has(x)),
			[],
			'an outcome is unreachable',
		);
		for (const { run, world } of seen.values()) {
			if (run.state === 'completed')
				assert.ok(world.hostSession > 0 || world.sessionLost || world.unreadable);
			if (run.obstacle === null && run.undecidedBlocks === 0 && run.failure === null)
				assert.ok(run.attempt <= run.maxAttempts);
		}
	});

	test(`${cli}: without further faults every state reaches a terminal run and a removed VM`, () => {
		const done = new Set(
			[...seen]
				.filter(
					([, s]) =>
						isTerminal(s.run.state)
						&& (s.world.vm === 'absent' || s.world.broken || s.run.failure === 'place_unavailable'),
				)
				.map(([k]) => k),
		);
		// Backward closure over hub steps plus agent exit and user answers, faults excluded.
		const previous = new Map<string, string[]>();
		for (const [k, s] of seen) {
			const calm = environment(s)
				.filter((n) => n.faults === s.faults)
				.map((n) => JSON.stringify(n));
			for (const n of [...(hubNext.get(k) ?? []), ...calm])
				previous.set(n, [...(previous.get(n) ?? []), k]);
		}
		const queue = [...done];
		for (let k = queue.pop(); k; k = queue.pop())
			for (const p of previous.get(k) ?? [])
				if (!done.has(p)) {
					done.add(p);
					queue.push(p);
				}
		const stuck = [...seen.keys()].filter((k) => !done.has(k));
		assert.equal(stuck.length, 0, `stuck: ${stuck[0]}`);
	});
}

test('the database accepts every reachable run and exactly the changes of state that happen', () => {
	const changes = new Set<string>();
	const runs = new Map<string, Run>();
	const steps = new Map<string, [Run, Run]>();
	for (const { seen } of Object.values(explored))
		for (const s of seen.values()) {
			runs.set(JSON.stringify(s.run), s.run);
			for (const n of [...perform(s, decide(s.run, observe(s))), ...environment(s)]) {
				if (n.run.state !== s.run.state) changes.add(`${s.run.state}>${n.run.state}`);
				steps.set(JSON.stringify([s.run, n.run]), [s.run, n.run]);
			}
		}
	assert.ok(runs.size > 100);
	const situations = Object.values(explored).reduce((sum, { seen }) => sum + seen.size, 0);
	console.log(
		`model: ${situations} situations, ${runs.size} different runs, ${steps.size} changes`,
	);
	const listed = Object.entries(TRANSITIONS).flatMap(([from, to]) => to.map((t) => `${from}>${t}`));
	assert.deepEqual([...changes].toSorted(), listed.toSorted());

	const db = new DatabaseSync(':memory:');
	db.exec(EXECUTION_DDL);
	const undo = (work: () => void) => {
		db.exec('SAVEPOINT s');
		try {
			work();
		} finally {
			db.exec('ROLLBACK TO s; RELEASE s');
		}
	};
	for (const run of runs.values()) undo(() => insertRun(db, run));
	for (const [before, after] of steps.values())
		undo(() => {
			insertRun(db, before);
			updateRun(db, before, after);
		});
	// Everything else is refused, whoever writes it.
	const all = RUN_STATES.flatMap((from) =>
		RUN_STATES.filter((to) => to !== from).map((to) => `${from}>${to}`),
	);
	for (const change of all.filter((c) => !changes.has(c))) {
		const [from, to] = change.split('>');
		const before = [...runs.values()].find((r) => r.state === from);
		assert.ok(before);
		undo(() => {
			insertRun(db, before);
			assert.throws(() => db.prepare('UPDATE runs SET state = ?').run(to ?? ''), change);
		});
	}
});

test('every reachable situation can be explained, and asks for a person only when one is needed', () => {
	for (const { seen, hubNext } of Object.values(explored))
		for (const [key, s] of seen) {
			const action = decide(s.run, observe(s));
			const { now, needsUser } = explain(s.run, action);
			assert.ok(now.length > 0);
			const waits = action.do === 'wait' && action.for === 'answer';
			const kept = ['place_unavailable', 'session_lost'].includes(s.run.failure ?? '');
			assert.equal(needsUser, waits || s.run.state === 'needs_input' || kept, key);
			assert.ok(explain(s.run, null).now.length > 0);
			// A person who is not asked must not be what the run depends on.
			if (!isTerminal(s.run.state) && !needsUser && hubNext.get(key)?.length === 0)
				assert.ok(environment(s).some((n) => n.faults === s.faults) || s.world.broken, key);
		}
});
