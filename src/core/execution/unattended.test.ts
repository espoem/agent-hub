import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { type DevvmHome, layerScript } from './image';
import { attemptPrompt } from './launch';
import { EXECUTION_DDL, readRun, updateRun } from './schema';
import {
	createRun,
	placeOf,
	prepareNext,
	removeLeftVms,
	type Request,
	RequestSchema,
} from './unattended';

const root = mkdtempSync(join(tmpdir(), 'unattended-'));
after(() => rmSync(root, { recursive: true, force: true }));

const request: Request = {
	taskId: 't',
	repo: '/r',
	cli: 'claude',
	prompt: 'p',
	model: 'mock-1',
	effort: null,
	baseCommit: 'a'.repeat(40),
	maxAttempts: 2,
	memoryGiB: 1,
	settings: {
		cpus: 2,
		timeoutSeconds: 60,
		checkpointSeconds: 60,
		setup: 'true',
		verify: 'true',
		verifySeconds: 60,
		secret: null,
		hosts: [],
	},
};

/** devvm in memory: remembers folders with a VM and the commands it got. */
function setup(name: string) {
	const dir = join(root, name);
	const vms = new Set<string>();
	const calls: string[][] = [];
	const home: DevvmHome = {
		slots: join(dir, 's'),
		saves: join(dir, 'saves'),
		sshConfig: join(dir, 'ssh_config'),
		async devvm(folder, args) {
			calls.push(args);
			if (args[0] === '--clone') vms.add(folder);
			if (args[0] === 'rm') vms.delete(folder);
			const list = [...vms].map((f) => ({ name: f.slice(-8), folder: f, status: 'Stopped' }));
			return { stdout: JSON.stringify({ vms: list }) };
		},
	};
	mkdirSync(home.slots, { recursive: true });
	const db = new DatabaseSync(':memory:');
	db.exec(`PRAGMA foreign_keys = ON; ${EXECUTION_DDL}`);
	const slots = () =>
		db
			.prepare('SELECT id, run_id FROM slots ORDER BY created_at')
			.all()
			.map((row) => ({ ...row }));
	return { db, home, vms, calls, slots };
}

test('a request without one of its fields is refused, so nothing depends on a default', () => {
	for (const key of Object.keys(request))
		assert.throws(() => RequestSchema.parse({ ...request, [key]: undefined }), key);
	for (const key of Object.keys(request.settings)) {
		const settings = { ...request.settings, [key]: undefined };
		assert.throws(() => RequestSchema.parse({ ...request, settings }), key);
	}
	assert.throws(() => RequestSchema.parse({ ...request, model: 'haiku' }), /model/);
});

test('every run knows its session before it starts, except agy, which picks its own', () => {
	const { db, home } = setup('session');
	const session = (cli: Request['cli'], model: string) =>
		readRun(db, createRun(db, home, { ...request, cli, model })).sessionId;
	assert.match(session('claude', 'mock-1') ?? '', /^[0-9a-f-]{36}$/);
	assert.match(session('opencode', 'mock/mock') ?? '', /^ses_[0-9a-f]{26}$/);
	assert.equal(session('agy', 'mock-1'), null);
});

test('a run takes the prepared VM once and keeps it after a crash of the hub', async () => {
	const { db, home, vms, calls, slots } = setup('slots');
	await prepareNext(db, home);
	await prepareNext(db, home);
	assert.equal(vms.size, 1, 'one VM is enough');
	assert.deepEqual(calls.at(-1), ['stop', '--here'], 'a VM that waits holds no memory');
	const [prepared] = slots();
	const first = createRun(db, home, request);
	placeOf(db, home, first);
	placeOf(db, home, first);
	assert.deepEqual(slots(), [{ ...prepared, run_id: first }]);
	placeOf(db, home, createRun(db, home, request));
	assert.equal(slots().length, 2);
});

test('a VM never opens its ports on this computer and never takes a default of devvm', async () => {
	const { db, home, calls } = setup('flags');
	await prepareNext(db, home);
	const create = calls.find(([first]) => first === '--clone') ?? [];
	const value = (flag: string) => create[create.indexOf(flag) + 1];
	assert.equal(value('--ports'), 'none');
	assert.equal(value('--network'), 'allowlist');
	assert.equal(value('--layers'), 'agent-hub');
	assert.equal(value('--agents'), 'none');
	assert.ok(create.includes('--no-devcontainer') && create.includes('--cpus'));
	assert.ok(create.includes('--memory') && !create.includes('--ssh-agent'));
});

test('after a crash only own VMs that nobody needs are removed', async () => {
	const { db, home, vms, slots } = setup('left');
	const add = async (change: Parameters<typeof updateRun>[2] | null, id: string) => {
		const folder = join(home.slots, slots().find((s) => s.run_id === id)?.id as string);
		await home.devvm(folder, ['--clone']);
		if (change) updateRun(db, readRun(db, id), change);
		return folder;
	};
	const make = () => {
		const id = createRun(db, home, request);
		placeOf(db, home, id);
		return id;
	};
	const [going, canceled, mute] = [make(), make(), make()];
	await prepareNext(db, home);
	const [prepared] = vms;
	const goingVm = await add(null, going);
	const canceledVm = await add(
		{ ...readRun(db, canceled), stop: 'cancel', state: 'canceled' },
		canceled,
	);
	const muteVm = await add(
		{ ...readRun(db, mute), state: 'failed', failure: 'place_unavailable' },
		mute,
	);
	const [anySlot] = slots();
	const half = join(home.slots, `${String(anySlot.id).slice(0, 4)}ffffff`);
	mkdirSync(half);
	await home.devvm(half, ['--clone']);

	const foreign = join(home.slots, 'xxxx000000');
	mkdirSync(foreign);
	await home.devvm(foreign, ['--clone']);

	const { removed, kept } = await removeLeftVms(db, home);
	assert.deepEqual([...vms].toSorted(), [prepared, goingVm, muteVm, foreign].toSorted());
	assert.deepEqual(readdirSync(home.slots).length, 4, 'the folders of removed VMs are gone');
	assert.deepEqual(removed.toSorted(), [canceledVm, half].map((f) => f.slice(-8)).toSorted());
	assert.deepEqual(kept, [muteVm.slice(-8)]);
	assert.equal(
		slots().some((s) => s.run_id === canceled),
		false,
	);
});

test('only an agent after the first attempt learns that something was interrupted', () => {
	const again = { prompt: 'the task', attempt: 2 };
	const told = attemptPrompt(again, 'make release');
	assert.match(told, /make release\n\nCheck its result first/);
	assert.ok(told.endsWith('the task'));
	assert.match(attemptPrompt(again, null), /Check their results before you repeat/);
	assert.equal(attemptPrompt({ ...again, attempt: 1 }, null), 'the task');
});

test('a command leaves its text only while it runs or when it was killed', () => {
	const notes = join(root, 'notes');
	mkdirSync(notes);
	const env = {
		...process.env,
		BASH_ENV: join(process.cwd(), 'config/devvm/note.sh'),
		AGENT_HUB_NOTES: notes,
	};
	const run = (command: string) =>
		execFileSync('bash', ['-c', command], { env, encoding: 'utf8' }).trim();
	assert.equal(run(`cat ${notes}/*; echo; bash -c 'ls ${notes}' | wc -l`).at(-1), '1');
	assert.deepEqual(readdirSync(notes), []);
	assert.throws(() => run('exit 3'), { status: 3 });
	assert.deepEqual(readdirSync(notes), []);
	// The program dies a moment before its shell, as when a whole attempt is killed.
	assert.throws(() => run('sh -c "kill -9 \\$\\$"'), { status: 137 });
	assert.equal(readdirSync(notes).length, 1);
});

test('the image takes the tools only from the lock file, and its script is valid', () => {
	const script = layerScript();
	const file = join(root, 'layer.sh');
	writeFileSync(file, script);
	execFileSync('bash', ['-n', file]);
	assert.match(script, /MISE_LOCKED=1 mise install/);
	assert.ok(existsSync('config/devvm/mise.lock'));
});

test('a VM without network limits counts as stopped, so nothing is done in it', async () => {
	const { db, home } = setup('net');
	const id = createRun(db, home, request);
	const place = placeOf(db, home, id);
	const folder = join(home.slots, readdirSync(home.slots)[0]);
	writeFileSync(`${folder}.run`, id);
	const vm = { name: 'x', folder, status: 'Running', net: 'unenforced' };
	home.devvm = async () => ({ stdout: JSON.stringify({ vms: [vm] }) });
	const touched = join(root, 'touched');
	writeFileSync(home.sshConfig, `Host x\n\tProxyCommand touch ${touched}\n`);
	assert.equal((await place.observe(readRun(db, id))).place, 'stopped');
	assert.ok(!existsSync(touched), 'the hub connected to it');
	vm.net = 'allowlist';
	await place.observe(readRun(db, id));
	assert.ok(existsSync(touched));
});
