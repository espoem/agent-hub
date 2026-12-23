/**
 * Golden scenarios of unattended runs: real CLIs in real VMs, a local model with fixed answers, no account.
 * Usage: tsx scripts/execution-golden.ts <empty folder> [scenario cli]
 * Without a scenario it runs all of them, three at a time, and writes results.json for execution-metrics.ts.
 */
import { execFileSync, fork, spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
} as const;
type Scenario = keyof typeof EXPECTED;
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
		timeout: '',
		allow: fetchPage,
		deny: fetchPage,
		// 2200 MB that hardly compress: too much for 1 GiB, enough for 2 GiB with compressed memory.
		oom: 'RUN:node ~/hungry.js && echo work > w.txt',
	};
	const checks: Partial<Record<Scenario, string>> = {
		'verify-fails': 'test -f missing.txt',
		allow: 'test -s page.html',
		deny: 'test -s page.html',
	};
	const models: Record<Run['cli'], string> = {
		claude: 'mock-1',
		opencode: 'mock/mock',
		pi: 'mock/mock',
		copilot: 'mock-1',
		// agy refuses a model that it does not know, even in front of the stand-in.
		agy: 'gemini-4-hydrogen',
	};
	const id = createRun(db, home, {
		taskId: 'golden',
		repo,
		cli,
		prompt:
			`${scenario === 'dash' ? '- ' : ''}Remember KOLIBRI-4242. ${commands[scenario] ?? slow}`.trim(),
		model: models[cli],
		effort: cli === 'agy' ? 'low' : null,
		baseCommit: git('rev-parse', 'HEAD'),
		maxAttempts: 2,
		memoryGiB: 1,
		settings: {
			cpus: 2,
			timeoutSeconds: scenario === 'timeout' ? 3 : 60,
			checkpointSeconds: scenario === 'vm-delete' ? 2 : 600,
			setup: setupScript(scenario === 'timeout' ? 6000 : 0),
			verify: checks[scenario] ?? 'test -f a.txt',
			verifySeconds: 60,
			secret: null,
			hosts: [],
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

const file = (name: string) =>
	readFileSync(join(import.meta.dirname, 'golden', name)).toString('base64');

const service = (env: string, command: string) =>
	`[Service]\\nEnvironment=${env}\\nExecStart=/bin/bash -lc "exec ${command}"\\nRestart=always\\n[Install]\\nWantedBy=default.target\\n`;

/** The stand-ins for the models and the settings that point every CLI at them. */
function setupScript(delayMs: number): string {
	const url = 'http://127.0.0.1:4555';
	const opencode = JSON.stringify({
		provider: {
			mock: {
				npm: '@ai-sdk/openai-compatible',
				name: 'mock',
				options: { baseURL: `${url}/v1`, apiKey: 'mock' },
				models: { mock: { name: 'mock' } },
			},
		},
		permission: 'allow',
	});
	const pi = JSON.stringify({
		providers: {
			mock: {
				baseUrl: `${url}/v1`,
				api: 'openai-completions',
				apiKey: 'mock',
				models: [{ id: 'mock' }],
			},
		},
	});
	const claude = JSON.stringify({
		env: {
			ANTHROPIC_BASE_URL: url,
			ANTHROPIC_API_KEY: 'mock',
			CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
		},
	});
	const units = '~/.config/systemd/user';
	return [
		`mkdir -p ~/.config/opencode ~/.pi/agent ~/.claude ~/.gemini/antigravity-cli ${units}`,
		`echo ${file('model.mjs')} | base64 -d > ~/model.mjs; echo ${file('gemini.mjs')} | base64 -d > ~/gemini.mjs`,
		`echo '${opencode}' > ~/.config/opencode/opencode.json; echo '${pi}' > ~/.pi/agent/models.json`,
		`echo '${claude}' > ~/.claude/settings.json`,
		`echo '{"modelProvider":"gemini"}' > ~/.gemini/antigravity-cli/settings.json`,
		`printf '${service(`MOCK_DELAY=${delayMs}`, 'node %%h/model.mjs 4555')}' > ${units}/mock.service`,
		`printf '${service('CWD=%%h/work', 'node %%h/gemini.mjs 4600 %%h/gemini.log')}' > ${units}/gemini.service`,
		`echo 'const c=require("crypto"),a=[];for(let i=0;i<44;i++){const b=Buffer.alloc(52428800);for(let o=0;o<b.length;o+=4096)c.randomFillSync(b,o,1400);a.push(b)}' > ~/hungry.js`,
		`printf 'export GEMINI_API_KEY=mock GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:4600 COPILOT_OFFLINE=true COPILOT_PROVIDER_BASE_URL=${url}/v1 COPILOT_PROVIDER_API_KEY=mock\\n' >> ~/.profile`,
		'systemctl --user daemon-reload; systemctl --user enable -q --now mock gemini; sleep 1',
	].join('\n');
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
	need(muted || r.scenario === 'timeout' || r.toolRuns >= 1, 'the agent did nothing');
	need(!r.toldWithoutReason, 'the first attempt was told about an earlier one');
	need(r.toldCommand !== false, 'the agent was not told what was interrupted');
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
