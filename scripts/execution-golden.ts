/**
 * Golden scenarios of unattended runs: real CLIs in real VMs, a local model with fixed answers, no account.
 * Usage: tsx scripts/execution-golden.ts <empty folder> [scenario cli]
 * Without a scenario it runs all of them, three at a time, and writes results.json for execution-metrics.ts.
 */
import { execFileSync, fork, spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type CheckResult, checkScript, GATE, readChecks } from '../src/core/execution/check';
import { buildImage, openDevvmHome } from '../src/core/execution/image';
import { AGENT_CLIS, nextAttempt, type Run } from '../src/core/execution/run';
import { EXECUTION_DDL, readRun, updateRun } from '../src/core/execution/schema';
import { recordUser, traceJson } from '../src/core/execution/trace';
import {
	continueRun,
	createRun,
	placeOf,
	prepareNext,
	removeLeftVms,
} from '../src/core/execution/unattended';
import { MODELS, setupScript } from './golden/setup';

/** State, or the reason of a failure, in which each scenario has to end. */
const EXPECTED = {
	ok: 'completed',
	dash: 'completed',
	'hub-kill': 'completed',
	'vm-kill': 'completed',
	'vm-delete': 'completed',
	'agent-kill': 'completed',
	allow: 'completed',
	oom: 'completed',
	deny: 'verify_failed',
	'verify-fails': 'verify_failed',
	cancel: 'canceled',
	timeout: 'timeout',
	'vm-mute': 'place_unavailable',
	prepared: 'completed',
	left: 'completed',
	'check-pass': 'completed',
	'check-fail': 'verify_failed',
	'check-no-lock': 'completed',
	'check-oom': 'completed',
	'check-idle': 'completed',
} as const;
type Scenario = keyof typeof EXPECTED;

/** The projects whose work the hub checks itself: their "test" script and what the checks have to say. */
const CHECKED: Partial<Record<Scenario, { test: string; outcomes: CheckResult['outcome'][] }>> = {
	'check-pass': { test: 'grep -q work w.txt', outcomes: ['passed', 'passed'] },
	'check-fail': { test: 'grep other w.txt', outcomes: ['passed', 'failed'] },
	'check-no-lock': { test: 'true', outcomes: ['not_run', 'not_run'] },
	// Too much for the first VM, so only the check repeats in a bigger one.
	'check-oom': { test: 'node ~/hungry.js', outcomes: ['passed', 'passed'] },
	// The agent changes nothing, so there is nothing to check.
	'check-idle': { test: 'false', outcomes: [] },
};
const DEPENDENCY = { ms: '2.1.3' };
const LOCK = {
	name: 'golden',
	lockfileVersion: 3,
	packages: {
		'': { name: 'golden', dependencies: DEPENDENCY },
		'node_modules/ms': {
			version: '2.1.3',
			resolved: 'https://registry.npmjs.org/ms/-/ms-2.1.3.tgz',
			integrity:
				'sha512-6FlzubTLZG3J2a/NVCAleEhjzq5oxgHyaCU9yYXvcLsvoVaHJq/s5xXI6/XXP6tz7R9xAOtHnSO/tXtF3WRTlA==',
		},
	},
};
const FAULTS: Scenario[] = ['vm-kill', 'vm-delete', 'agent-kill', 'hub-kill'];
const ALL: [Scenario, Run['cli']][] = [
	...AGENT_CLIS.flatMap((cli) =>
		[...FAULTS, 'ok' as const, 'dash' as const].map((s): [Scenario, Run['cli']] => [s, cli]),
	),
	...(['allow', 'deny', 'cancel', 'timeout', 'verify-fails', 'oom'] as const).map(
		(s): [Scenario, Run['cli']] => [s, 'opencode'],
	),
	['vm-mute', 'claude'],
	['prepared', 'pi'],
	['left', 'opencode'],
	...(Object.keys(CHECKED) as Scenario[]).map((s): [Scenario, Run['cli']] => [s, 'opencode']),
];

const [rootArg = '', scenarioArg, cliArg = 'opencode', childId] = process.argv.slice(2);
const root = resolve(rootArg);
const homeRoot = process.env.AGENT_HUB_VM_HOME ?? join(root, 'vm');
const home = openDevvmHome(homeRoot);
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

type Result = {
	scenario: Scenario;
	cli: string;
	end: string;
	attempts: number;
	files: string[];
	/** The line written before the fault is in the saved work. Null without a fault. */
	markKept: boolean | null;
	toolRuns: number;
	sessionKept: boolean;
	/** The agent was told which command the fault interrupted. Null where that does not apply. */
	toldCommand: boolean | null;
	/** Told about an earlier attempt in the first one. */
	toldWithoutReason: boolean;
	/** Results of the checks of the hub itself. */
	checks: string[];
	vmGone: boolean;
	recoverySeconds: number | null;
	steps: { action: string; seconds: number; parts: unknown; error: string | null }[];
};

async function runScenario(scenario: Scenario, cli: Run['cli']): Promise<void> {
	const dir = join(root, `${scenario}-${cli}`);
	const repo = join(dir, 'repo');
	const dbPath = join(dir, 'hub.sqlite');
	if (childId) {
		await continueRun(new DatabaseSync(dbPath), home, childId);
		return;
	}
	mkdirSync(repo, { recursive: true });
	const git = (...args: string[]) =>
		execFileSync('git', ['-C', repo, ...args], { stdio: ['ignore', 'pipe', 'ignore'] })
			.toString()
			.trim();
	git('init', '-q', '-b', 'main');
	writeFileSync(join(repo, 'a.txt'), 'a\n');
	const checked = CHECKED[scenario];
	if (checked) {
		const scripts = { lint: `node -e "require('ms')('1s')"`, test: checked.test };
		const manifest = { name: 'golden', scripts, dependencies: DEPENDENCY };
		writeFileSync(join(repo, 'package.json'), JSON.stringify(manifest));
		if (scenario !== 'check-no-lock')
			writeFileSync(join(repo, 'package-lock.json'), JSON.stringify(LOCK));
	}
	git('add', '-A');
	git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'a');
	const db = new DatabaseSync(dbPath);
	db.exec(`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; ${EXECUTION_DDL}`);
	if (scenario === 'prepared') await prepareNext(db, home);

	// Each run of the slow command adds one line, so a lost or repeated step is visible.
	const slow = 'RUN:cat /proc/sys/kernel/random/uuid >> w.txt; sleep 10';
	const fetchPage = 'RUN:curl -sf -m 9 https://example.com > page.html; echo tried > w.txt';
	const quick = 'RUN:echo work > w.txt';
	const commands: Partial<Record<Scenario, string>> = {
		ok: quick,
		dash: quick,
		'verify-fails': quick,
		prepared: quick,
		left: quick,
		'check-pass': quick,
		'check-fail': quick,
		'check-no-lock': quick,
		'check-oom': quick,
		'check-idle': 'RUN:true',
		timeout: '',
		allow: fetchPage,
		deny: fetchPage,
		// 1100 MB in the heap of node that hardly compress: more than 1 GiB, with room to spare in 2 GiB.
		oom: 'RUN:node ~/hungry.js && echo work > w.txt',
	};
	const checks: Partial<Record<Scenario, string>> = {
		'verify-fails': 'test -f missing.txt',
		oom: 'test -f w.txt',
		allow: 'test -s page.html',
		deny: 'test -s page.html',
	};
	const base = git('rev-parse', 'HEAD');
	const id = createRun(db, home, {
		taskId: 'golden',
		repo,
		cli,
		prompt:
			`${scenario === 'dash' ? '- ' : ''}Remember KOLIBRI-4242. ${commands[scenario] ?? slow}`.trim(),
		model: MODELS[cli],
		effort: cli === 'agy' ? 'low' : null,
		baseCommit: base,
		maxAttempts: 2,
		memoryGiB: 1,
		settings: {
			cpus: 2,
			timeoutSeconds: scenario === 'timeout' ? 3 : 60,
			checkpointSeconds: scenario === 'vm-delete' ? 2 : 600,
			setup: setupScript(scenario === 'timeout' ? 6000 : 0),
			verify: checked ? checkScript(GATE, base) : (checks[scenario] ?? 'test -f a.txt'),
			verifySeconds: 60,
			secret: null,
			hosts: checked ? ['registry.npmjs.org'] : [],
		},
	});
	const place = placeOf(db, home, id);
	const slot = String(db.prepare('SELECT id FROM slots WHERE run_id = ?').get(id)?.id);
	const folder = join(home.slots, slot);
	const vmName = async (): Promise<string | undefined> =>
		(
			JSON.parse((await home.devvm(root, ['ls', '--json'])).stdout).vms as {
				name: string;
				folder: string;
			}[]
		).find((vm) => vm.folder === folder)?.name;

	const ref = `refs/agent-hub/runs/${id}`;
	const savedFile = (path: string) => {
		try {
			return git('show', `${ref}:${path}`);
		} catch {
			return '';
		}
	};
	let mark = '';
	let faultAt = 0;
	const whenWorking = async () => {
		for (;;) {
			await pause(300);
			const run = readRun(db, id);
			if (run.state !== 'active') continue;
			const seen = await place.observe(run).catch(() => null);
			if (seen?.agent === 'alive') break;
		}
		while (!mark)
			mark = (await place.ssh('cat ~/work/w.txt 2>/dev/null || true').catch(() => '')).trim();
		if (scenario !== 'vm-delete') return pause(2500);
		// The VM goes only after a checkpoint has carried the line to the host.
		while (!savedFile('w.txt').includes(mark)) await pause(200);
	};
	/** The connection can fail at the moment of the fault, which is not what the scenario tests. */
	const repeat = async (command: string) => {
		for (let left = 3; left > 0; left--) {
			try {
				return await place.ssh(command);
			} catch (error) {
				console.error(`The fault is tried again: ${String(error)}`);
				await pause(500);
			}
		}
		throw new Error('The fault could not be made.');
	};
	const breakIt = async () => {
		await whenWorking();
		faultAt = performance.now();
		if (scenario === 'vm-kill')
			execFileSync('pkill', ['-9', '-f', `limactl hostagent.*${await vmName()}/`]);
		if (scenario === 'vm-mute')
			await place
				.ssh('sudo systemctl mask --now ssh.socket ssh.service; sudo pkill sshd')
				.catch(() => {});
		if (scenario === 'vm-delete')
			await home.devvm(folder, ['rm', '--here', '--force', '--no-export', '--no-clone-check']);
		if (scenario === 'agent-kill')
			await repeat(`systemctl --user kill -s KILL run-${id}-1; rm -f ~/run/${id}/1/exit`);
		if (scenario === 'cancel') {
			const run = readRun(db, id);
			updateRun(db, run, { ...run, stop: 'cancel' });
			recordUser(db, run, { do: 'cancel' });
		}
	};
	if (scenario === 'hub-kill') {
		const child = fork(process.argv[1], [root, scenario, cli, id], { execArgv: process.execArgv });
		await whenWorking();
		child.kill('SIGKILL');
		faultAt = performance.now();
		await pause(1500);
	} else if ([...FAULTS, 'vm-mute', 'cancel'].includes(scenario)) void breakIt();

	const limits = { giveUpMs: 5000 };
	let run: Run;
	if (scenario === 'left') {
		// The hub dies after the run is settled and before its VM is removed.
		const child = fork(process.argv[1], [root, scenario, cli, id], { execArgv: process.execArgv });
		while (readRun(db, id).state !== 'completed') await pause(20);
		child.kill('SIGKILL');
		await removeLeftVms(db, home);
		run = readRun(db, id);
	} else run = await continueRun(db, home, id, undefined, limits);
	if (run.state === 'needs_input') {
		if (await vmName()) throw new Error('A run that waits for an answer holds a VM.');
		db.prepare("UPDATE approvals SET decision = ?, decided_at = 'now' WHERE run_id = ?").run(
			scenario === 'allow' ? 'allow_run' : 'deny',
			id,
		);
		recordUser(db, run, { do: scenario });
		updateRun(db, run, nextAttempt(run));
		run = await continueRun(db, home, id, undefined, limits);
	}
	const session = join(dir, 'session');
	mkdirSync(session);
	// A VM that stopped answering before the first copy leaves no session.
	const saved = join(home.saves, `${id}.tar.gz`);
	if (existsSync(saved)) execFileSync('tar', ['xzf', saved, '-C', session]);
	const inSession = (text: string) =>
		execFileSync('sh', ['-c', 'grep -rlaF -- "$1" . | wc -l', 'sh', text], { cwd: session })
			.toString()
			.trim() !== '0';
	const report = join(home.saves, `${id}.${run.verifiedAttempt}.verify.log`);
	const said = checked ? readFileSync(report, 'utf8') : '';
	const result: Result = {
		scenario,
		cli,
		end: run.failure ?? run.state,
		attempts: run.attempt,
		files: savedFile('') === '' ? [] : git('ls-tree', '--name-only', ref).split('\n'),
		markKept: mark === '' ? null : savedFile('w.txt').includes(mark),
		toolRuns: savedFile('w.txt').split('\n').filter(Boolean).length,
		sessionKept: inSession('KOLIBRI-4242'),
		toldCommand:
			FAULTS.includes(scenario) && run.attempt > 1
				? inSession('was running at that moment') && inSession('sleep 10')
				: null,
		toldWithoutReason: run.attempt === 1 && inSession('Your previous attempt'),
		checks: said === '' ? [] : readChecks(GATE, said).map((c) => c.outcome),
		vmGone: (await vmName()) === undefined,
		recoverySeconds: faultAt ? Math.round((performance.now() - faultAt) / 100) / 10 : null,
		steps: traceJson(db, id, 200).steps.map(({ action, ms, parts, error }) => ({
			action: action.do,
			seconds: (ms ?? 0) / 1000,
			parts,
			error,
		})),
	};
	console.log(JSON.stringify(result));
}

function problems(r: Result): string[] {
	const found: string[] = [];
	const need = (ok: boolean, text: string) => {
		if (!ok) found.push(text);
	};
	const muted = r.scenario === 'vm-mute';
	need(r.end === EXPECTED[r.scenario], `ended as ${r.end}`);
	need(r.vmGone !== muted, muted ? 'the VM with unsaved work was removed' : 'the VM is left');
	need(muted || r.markKept !== false, 'work lost');
	const idle = r.scenario === 'timeout' || r.scenario === 'check-idle';
	need(muted || idle || r.toolRuns >= 1, 'the agent did nothing');
	need(!r.toldWithoutReason, 'the first attempt was told about an earlier one');
	need(r.toldCommand !== false, 'the agent was not told what was interrupted');
	const outcomes = CHECKED[r.scenario]?.outcomes ?? [];
	need(r.checks.join() === outcomes.join(), `the checks said ${r.checks.join() || 'nothing'}`);
	return found;
}

async function runAll(): Promise<void> {
	mkdirSync(root, { recursive: true });
	await buildImage(home, homeRoot);
	const queue = [...ALL];
	const results: Result[] = [];
	const failed: string[] = [];
	const worker = async () => {
		for (let next = queue.shift(); next; next = queue.shift()) {
			const name = next.join('-');
			if (existsSync(join(root, name))) throw new Error(`${name} exists. Give an empty folder.`);
			const log = createWriteStream(join(root, `${name}.log`));
			let out = '';
			const child = spawn(process.execPath, [...process.execArgv, process.argv[1], root, ...next], {
				env: { ...process.env, AGENT_HUB_VM_HOME: homeRoot },
				timeout: 240_000,
			});
			child.stdout.on('data', (d) => (out += d)).pipe(log, { end: false });
			child.stderr.pipe(log, { end: false });
			await new Promise((done) => child.on('close', done));
			const line = out.split('\n').find((l) => l.startsWith('{"scenario"'));
			const result = line ? (JSON.parse(line) as Result) : null;
			if (result) results.push(result);
			const wrong = result ? problems(result) : ['no result'];
			if (wrong.length > 0) failed.push(name);
			console.log(`${wrong.length > 0 ? 'FAIL' : 'ok  '} ${name} ${wrong.join(', ')}`);
		}
	};
	await Promise.all([worker(), worker(), worker()]);
	const seconds = (action: string) =>
		results.flatMap((r) =>
			r.steps.filter((s) => s.action === action && !s.error).map((s) => s.seconds),
		);
	const faults = results.filter((r) => FAULTS.includes(r.scenario));
	const measured = {
		golden_scenarios_passed: ALL.length - failed.length,
		golden_scenarios_failed: failed.length,
		sessions_lost_after_fault: faults.filter((r) => !r.sessionKept).length,
		work_lost_after_fault: faults.filter((r) => !r.markKept).length,
		double_starts: faults.filter((r) => r.toolRuns > r.attempts).length,
		open_vm_seconds: seconds('open_place'),
		start_agent_seconds: seconds('start_agent'),
		save_seconds: seconds('save'),
		close_vm_seconds: seconds('close_place'),
		recovery_seconds: faults.flatMap((r) => r.recoverySeconds ?? []),
	};
	writeFileSync(join(root, 'results.json'), JSON.stringify(measured));
	console.log(`${measured.golden_scenarios_passed} of ${ALL.length} passed`);
	process.exitCode = failed.length > 0 ? 1 : 0;
}

if (scenarioArg) await runScenario(scenarioArg as Scenario, cliArg as Run['cli']);
else await runAll();
