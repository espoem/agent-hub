/**
 * The devvm execution place. One slot is an empty host folder with its VM; the work lives in `~/work`
 * inside the VM, the same path in every VM, so a saved session can continue in any slot.
 * The host only pushes and fetches git objects. It never runs anything inside a folder an agent wrote.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { AGY_RESERVE, agentCommand, attemptPrompt } from './launch';
import { findObstacle } from './obstacle';
import { MEMORY_SIZES, type Observation, type Run } from './run';
import type { Saved } from './schema';
import type { Measure, Place } from './supervisor';
import { type DevvmHome, IMAGE } from './image';

const exec = promisify(execFile);

/** What the user states for one run. Everything has to be given, nothing falls back to a default of devvm. */
export const SettingsSchema = z.strictObject({
	cpus: z.int().min(1),
	/** The agent is ended after this time. */
	timeoutSeconds: z.int().min(1),
	/** How much agent time may be lost when the VM disappears. */
	checkpointSeconds: z.int().min(1),
	/** Bash commands that prepare the VM for the project and the CLI. */
	setup: z.string().min(1),
	/** Bash command that decides whether the saved work is good. */
	verify: z.string().min(1),
	verifySeconds: z.int().min(1),
	/** Name of a secret kept by devvm. The VM sees a placeholder, its proxy puts the value into requests. */
	secret: z.string().min(1).nullable(),
	/** Addresses the VM may reach besides those of Linux packages, node, and GitHub, which devvm always allows. */
	hosts: z.array(z.string().min(1)),
});
export type Settings = z.infer<typeof SettingsSchema>;

/** Update checks and usage reports of the CLIs. They stay blocked, and the user is not asked about them. */
const OWN_TRAFFIC =
	/^(antigravity-cli-auto-updater-\d+\.us-central1\.run\.app|play\.googleapis\.com|cafe\.github\.com|(exp|telemetry)\.individual\.githubcopilot\.com)$/;

/**
 * In the memory of the VM, so both are gone after a crash. The index lets git skip files that did not change:
 * without it every checkpoint reads the whole project.
 */
const CHECKED = '/dev/shm/save-checked';
const INDEX = '/dev/shm/save.index';

const refOf = (run: Run) => `refs/agent-hub/runs/${run.id}`;

/**
 * As much as the largest VM has. Node takes about half of a small VM as its limit and gives up there, so the
 * kernel never runs out and the run would not get more memory.
 */
const NODE_HEAP = `NODE_OPTIONS=--max-old-space-size=${1024 * Math.max(...MEMORY_SIZES)}`;

/** Bytes of an interrupted command that the agent is shown. */
const NOTE_LIMIT = 4000;

/** Bytes kept from the end of each output stream. */
const OUTPUT_LIMIT = 200_000;

/** SQLite says that a file is damaged (11) or no database (26). Any other error is not an answer. */
const CHECK_DB =
	'try { const db = new (require("node:sqlite").DatabaseSync)(process.argv[1], { timeout: 5000 }); process.exitCode = db.prepare("pragma quick_check").get().quick_check === "ok" ? 0 : 1 } catch (e) { process.exitCode = [11, 26].includes(e.errcode & 255) ? 1 : 2 }';

/** Prints yes or no. A test that could not be made fails the command instead of looking like a lost session. */
const askSession = (run: Run): string =>
	`(${sessionTest(run)}); case $? in 0) echo yes;; 1) echo no;; *) exit 1;; esac`;

/** Does the VM hold a conversation the CLI can continue? An empty one does not count. Exits with 0 or 1; anything else is an error. */
const sessionTest = ({ cli, sessionId }: Run): string =>
	({
		claude: `grep -qs '"type":"user"' ~/.claude/projects/*/${sessionId}.jsonl || false`,
		opencode: `grep -qsa ${sessionId} ~/.local/share/opencode/*.db* || false`,
		pi: `grep -qs '"role":"user"' ~/.pi/agent/sessions/*/*${sessionId}.jsonl || false`,
		copilot: `grep -qs '"type":"user.message"' ~/.copilot/session-state/${sessionId}/events.jsonl || false`,
		// Counts even when empty: agy continues only conversations that it made itself.
		agy: `if [ -e ~/${AGY_CONVERSATIONS}/${sessionId}.db ]; then node -e '${CHECK_DB}' ~/${AGY_CONVERSATIONS}/${sessionId}.db; else false; fi`,
	})[cli];

const AGY_CONVERSATIONS = '.gemini/antigravity-cli/conversations';

/** Prints one session as a tar archive. Needed for the CLIs that `devvm history` does not know. */
const packSession = ({ cli, sessionId }: Run): string | null =>
	cli === 'copilot'
		? // Copied first, because tar fails on a file that grows. No folder yet is an empty archive.
			`set -e; t=$(mktemp -d); cd; if [ -d .copilot/session-state/${sessionId} ]; then cp -r --parents .copilot/session-state/${sessionId} $t; fi; tar czf - -C $t .; rm -r $t`
		: cli === 'agy'
			? // agy may be writing, so SQLite makes the copy.
				`set -e; t=$(mktemp -d); mkdir -p $t/${AGY_CONVERSATIONS}; node -e 'new (require("node:sqlite").DatabaseSync)(process.argv[1], { timeout: 5000 }).prepare("VACUUM INTO ?").run(process.argv[2])' ~/${AGY_CONVERSATIONS}/${sessionId}.db $t/${AGY_CONVERSATIONS}/${sessionId}.db; tar czf - -C $t .gemini; rm -r $t`
			: null;

/** Makes the folder that devvm ties a VM to, and the VM, unless they exist. */
async function createVm(home: DevvmHome, slot: string, cpus: number, memoryGiB: number) {
	if (!existsSync(join(slot, '.git'))) {
		await exec('git', ['init', '-q', slot]);
		// devvm refuses to clone a repository without a commit.
		const as = ['-c', 'user.name=agent-hub', '-c', 'user.email=agent-hub@localhost'];
		await exec('git', [
			'-C',
			slot,
			...as,
			'commit',
			'-q',
			'--allow-empty',
			'--no-verify',
			'-m',
			'slot',
		]);
	}
	await home.devvm(
		slot,
		[
			'--clone',
			'--here',
			'--no-input',
			'--no-devcontainer',
			'--agents',
			'none',
			'--tools',
			'none',
			'--layers',
			IMAGE,
			// Without `none` devvm opens every port of the VM on this computer.
			'--network',
			'allowlist',
			'--ports',
			'none',
			'--cpus',
			String(cpus),
			'--memory',
			String(memoryGiB),
		],
		180_000,
	);
}

/** Memory of a VM while it is made in advance. */
export const PREPARED_GIB = 1;

/** A VM for the next run, whichever CLI it uses. It is stopped, so it takes disk but no memory. */
export async function prepareVm(home: DevvmHome, slot: string): Promise<void> {
	await createVm(home, slot, 2, PREPARED_GIB);
	await home.devvm(slot, ['stop', '--here'], 60_000);
}

export class DevvmPlace implements Place {
	readonly #home: DevvmHome;
	readonly #slot: string;
	readonly #o: Settings;
	#name = '';
	#savedAt = performance.now();

	constructor(home: DevvmHome, slot: string, settings: Settings) {
		this.#home = home;
		this.#slot = slot;
		this.#o = settings;
		mkdirSync(slot, { recursive: true });
		// Sessions and output are private.
		mkdirSync(home.saves, { recursive: true, mode: 0o700 });
	}

	async observe(run: Run): Promise<Observation> {
		const seen: Observation = {
			place: 'absent',
			agent: 'not_started',
			sessionPresent: false,
			exportAvailable: existsSync(this.#exportPath(run)),
			checkpointDue: performance.now() - this.#savedAt > this.#o.checkpointSeconds * 1000,
			tooSmall: false,
			wait: null,
		};
		const { stdout } = await this.#devvm(['ls', '--json']);
		type Vm = { name: string; status: string; folder: string; net: string };
		const vm = (JSON.parse(stdout).vms as Vm[]).find((v) => v.folder === this.#slot);
		if (!vm) return seen;
		this.#name = vm.name;
		// Made in advance, or by a hub that died before the VM was set up for this run.
		if (!existsSync(this.#opened) || readFileSync(this.#opened, 'utf8') !== run.id) {
			return { ...seen, place: 'unprepared' };
		}
		// A start that was cut off leaves a VM that runs without its network limits. The next start ends it.
		if (vm.status !== 'Running' || vm.net !== 'allowlist') return { ...seen, place: 'stopped' };
		const dir = `run/${run.id}/${run.attempt}`;
		let answer: string;
		try {
			// A dead unit without exit file means the VM went down under it.
			answer = await this.ssh(
				`exec 9>~/run.lock; flock -w 20 9 || { echo busy; exit; }; cd; unit=$(systemctl --user show -p ActiveState --value run-${run.id}-${run.attempt}); if [ ! -d ${dir} ]; then echo not_started; elif [ "$unit" != inactive ]; then echo alive; elif [ -f ${dir}/exit ]; then echo exited; else echo lost; fi; ${askSession(run)}; free -m | awk 'NR==2 { print $2 / 1024 }'`,
				undefined,
				30_000,
			);
		} catch (error) {
			// 255 is ssh itself. Any other failure means that the VM answers and the question was wrong.
			const { code, killed } = error as { code?: number; killed?: boolean };
			if (code !== 255 && !killed) throw error;
			return { ...seen, place: 'stopped' };
		}
		const [agent, present, memory] = answer.trim().split('\n');
		// The start command of a hub that died is still at work.
		if (agent === 'busy') return { ...seen, place: 'ready', agent: 'alive', checkpointDue: false };
		return {
			...seen,
			place: 'ready',
			agent: agent as Observation['agent'],
			sessionPresent: present === 'yes',
			// The kernel keeps a part for itself, so 1 GiB shows up as 0.93.
			tooSmall: Number(memory) < run.memoryGiB * 0.8,
		};
	}

	async open(run: Run, measure: Measure): Promise<void> {
		rmSync(this.#opened, { force: true });
		if ((await this.observe(run)).place === 'absent') {
			await measure('create', () => createVm(this.#home, this.#slot, this.#o.cpus, run.memoryGiB));
		} else {
			// Holds from the next start, so a VM made in advance gets the size that this run asks for.
			const size = ['--cpus', String(this.#o.cpus), '--memory', String(run.memoryGiB)];
			await this.#devvm(['size', '--here', '--no-input', ...size]);
		}
		await this.#allow(this.#o.hosts);
		if (this.#o.secret !== null) {
			await this.#devvm(['secret', 'use', '--here', this.#o.secret]);
			// The VM gets the placeholder only when it starts again.
			await measure('stop', () => this.#devvm(['stop', '--here'], 60_000));
		}
		// Does nothing in a VM that runs.
		await measure('start', () => this.start());
		await this.observe(run);
		await measure('setup', () => this.ssh(`set -e; ${this.#o.setup}\nsync`, undefined, 300_000));
		writeFileSync(this.#opened, run.id);
	}

	async resize(run: Run): Promise<void> {
		await this.#devvm(['size', '--here', '--no-input', '--memory', String(run.memoryGiB)]);
		await this.#devvm(['stop', '--here'], 60_000);
	}

	/** Returns only after the empty conversation is on the host, so its id can never point to nothing. */
	async reserveSession(run: Run): Promise<string> {
		const printed = await this.ssh(
			`mkdir -p ~/work; cd ~/work; bash -lc '/opt/agent-hub/agents/${AGY_RESERVE.join(' ')}' </dev/null`,
		);
		const id = /"conversation_id":"([0-9a-f-]{36})"/.exec(printed)?.[1];
		if (id === undefined) throw new Error('agy did not reserve a conversation.');
		await this.#exportSession({ ...run, sessionId: id });
		return id;
	}

	async #exportSession(run: Run): Promise<void> {
		const file = this.#exportPath(run);
		const pack = packSession(run);
		if (pack === null) await this.#devvm(['history', 'export', `${file}.tmp`]);
		else {
			const packed = Buffer.from(
				await this.ssh(`set -o pipefail; (${pack}) | base64 -w0`),
				'base64',
			);
			writeFileSync(`${file}.tmp`, packed, { mode: 0o600 });
		}
		renameSync(`${file}.tmp`, file);
	}

	/**
	 * Takes 5 s. After a hard kill Lima's helper in the VM sometimes does not come up, and Lima waits for it for
	 * minutes although the VM works. The next look at the VM decides then, not this command.
	 */
	start(): Promise<unknown> {
		return this.#devvm(['--here', '--no-input'], 25_000);
	}

	/**
	 * Gives the attempt a new `.git` at the newest saved commit, otherwise at the base. The old one is not
	 * trusted: a killed VM leaves a broken index. Files that git ignores, such as dependencies, stay.
	 */
	async startAgent(
		run: Run,
		resume: boolean,
		trace: string,
		allowedHosts: string[],
		measure: Measure,
	): Promise<void> {
		const { sessionId } = run;
		if (sessionId === null) throw new Error('No session id.');
		const saved = await this.#hostGit(run, ['rev-parse', '-q', '--verify', refOf(run)]).catch(
			() => '',
		);
		// Here and not in `open`: an answer can come while the VM of the attempt before is still up.
		await measure('hosts', () => this.#allow(allowedHosts));
		await measure('push', () => this.#pushToVm(run, saved.trim() || run.baseCommit, 'start'));
		const note = this.#notePath(run);
		const prompt = attemptPrompt(run, existsSync(note) ? readFileSync(note, 'utf8') : null);
		const quoted = agentCommand({ ...run, prompt, sessionId }, resume).map(
			(a) => `'${a.replaceAll("'", `'\\''`)}'`,
		);
		const launch = `/opt/agent-hub/launch.sh ${run.id} ${run.attempt} ${this.#o.timeoutSeconds} -- env ${NODE_HEAP} TRACEPARENT=${trace} AGENT_HUB_RUN_ID=${run.id} ${quoted.join(' ')}`;
		const script =
			// The lock covers a hub that died after sending this: its successor waits until the start is over.
			`set -e; exec 9>~/run.lock; flock 9; if [ ! -d ~/run/${run.id}/${run.attempt} ]; then ${resume ? '' : `rm -f ~/.claude/projects/*/${run.sessionId}.jsonl;`} mkdir -p ~/work; cd ~/work; rm -rf .git; git init -q; git fetch -q ~/save.git start; git checkout -q -f -B work FETCH_HEAD; cp -p .git/index ${INDEX}; fi; ${launch}`;
		await measure('launch', () => this.ssh(script));
	}

	stopAgent(run: Run): Promise<string> {
		return this.ssh(`systemctl --user stop run-${run.id}-${run.attempt}`);
	}

	/** Work first, session second; both are complete on the host before the caller writes the database. */
	async save(run: Run, measure: Measure): Promise<Saved> {
		const commit = await measure('work', () => this.#saveWork(run));
		const file = this.#exportPath(run);
		await measure('session', async () => {
			// An older export with a conversation beats a newer one without.
			if ((await this.ssh(askSession(run))).trim() === 'yes' || !existsSync(file))
				await this.#exportSession(run);
		});
		this.#savedAt = performance.now();
		return measure('result', async () => ({
			...(await this.#readResult(run)),
			commit,
			exportSha256: createHash('sha256').update(readFileSync(file)).digest('hex'),
		}));
	}

	async #saveWork(run: Run): Promise<string> {
		const parent = (
			await this.#hostGit(run, ['rev-parse', '-q', '--verify', refOf(run)]).catch(() => '')
		).trim();
		await this.#pushToVm(run, parent || run.baseCommit, 'parent');
		// Own repository and index, so neither the agent's git settings nor a broken `.git` matter.
		// The note is read right after the snapshot: a command whose work is in the snapshot is still running then.
		const printed = await this.ssh(
			`set -e; export GIT_DIR=~/save.git GIT_WORK_TREE=~/work GIT_INDEX_FILE=${INDEX}; cd ~/work; [ -e ${INDEX} ] || git read-tree parent; git add -A; tree=$(git write-tree); if [ "$tree" = "$(git rev-parse parent^{tree})" ]; then git rev-parse parent; else git -c user.name=agent-hub -c user.email=agent-hub@localhost commit-tree -p parent -m 'agent work, attempt ${run.attempt}' $tree; fi | tee ~/save.commit; git update-ref refs/heads/saved $(cat ~/save.commit); cd ~/run/${run.id}/${run.attempt}/notes 2>/dev/null || exit 0; echo known; case "$(cat ../exit 2>/dev/null)" in success*|exit-code*) ;; *) cat * 2>/dev/null | head -c ${NOTE_LIMIT};; esac`,
		);
		const [commit, known, ...note] = printed.split('\n');
		// On the host before the work, so that work is never there without the command that made it. A new VM
		// after a lost one knows nothing about this attempt; what the last checkpoint saved stays then.
		if (note.join('').trim()) writeFileSync(this.#notePath(run), note.join('\n'), { mode: 0o600 });
		else if (known === 'known') rmSync(this.#notePath(run), { force: true });
		await this.#hostGit(run, [
			'-c',
			'fetch.fsckObjects=true',
			'fetch',
			'-q',
			'--no-recurse-submodules',
			'--no-tags',
			this.#remote(),
			`+refs/heads/saved:${refOf(run)}`,
		]);
		return commit.trim();
	}

	/** How the attempt ended. An attempt that still works, or died, has no exit code. */
	async #readResult(run: Run): Promise<Omit<Saved, 'commit' | 'exportSha256'>> {
		const exit = (
			await this.ssh(`cat ~/run/${run.id}/${run.attempt}/exit 2>/dev/null || true`)
		).trim();
		const [result, status] = exit.split(' ');
		const output = await this.ssh(
			`cd ~/run/${run.id}/${run.attempt} 2>/dev/null && tail -c ${OUTPUT_LIMIT} out err || true`,
		);
		writeFileSync(join(this.#home.saves, `${run.id}.${run.attempt}.log`), output, { mode: 0o600 });
		const { stdout } = await this.#devvm(['network', 'log', '--here', '--blocked', '--json']);
		return {
			blockedHosts: [
				...new Set((JSON.parse(stdout).blocked as { host: string }[]).map((b) => b.host)),
			].filter((host) => !OWN_TRAFFIC.test(host)),
			outOfMemory: result === 'oom-kill',
			timedOut: result === 'timeout',
			obstacle: result === 'exit-code' ? findObstacle(output) : null,
			output: output.slice(-4000),
			exitCode:
				result === 'success'
					? 0
					: result === 'exit-code'
						? Number(status)
						: result === 'timeout'
							? 124
							: null,
		};
	}

	async importSession(run: Run): Promise<void> {
		if (packSession(run) === null) await this.#devvm(['history', 'import', this.#exportPath(run)]);
		else await this.ssh('tar xzf - -C ~', readFileSync(this.#exportPath(run)));
		// An export without a usable conversation is put aside, never overwritten and never tried again.
		if ((await this.ssh(`sync; ${askSession(run)}`)).trim() === 'no')
			renameSync(this.#exportPath(run), `${this.#exportPath(run)}.unreadable`);
	}

	/** A copy that failed is tried again after a full interval. The agent keeps working. */
	postponeCheckpoint(): void {
		this.#savedAt = performance.now();
	}

	/**
	 * Checks the saved commit in a clean checkout, not the folder the agent left behind. A lost connection
	 * throws: it says nothing about the work.
	 */
	async verify(run: Run, commit: string): Promise<'passed' | 'failed' | 'out_of_memory'> {
		await this.#pushToVm(run, commit, 'verify');
		await this.ssh('rm -rf ~/verify && git clone -q -b verify ~/save.git ~/verify');
		const result = await this.ssh(
			`kills() { awk '$1 == "oom_kill" { print $2 }' /proc/vmstat; }; cd ~/verify; before=$(kills); ${NODE_HEAP} timeout -k 3 ${this.#o.verifySeconds} bash -lc '${this.#o.verify.replaceAll("'", `'\\''`)}' >~/verify.log 2>&1; echo $? $(($(kills) - before))`,
			undefined,
			(this.#o.verifySeconds + 30) * 1000,
		);
		const log = await this.ssh(`tail -c ${OUTPUT_LIMIT} ~/verify.log`);
		writeFileSync(join(this.#home.saves, `${run.id}.${run.attempt}.verify.log`), log, {
			mode: 0o600,
		});
		const [code, killed] = result.trim().split(' ');
		if (code === '0') return 'passed';
		return killed === '0' ? 'failed' : 'out_of_memory';
	}

	close(): Promise<unknown> {
		return this.#devvm(['rm', '--here', '--force', '--no-export', '--no-clone-check']);
	}

	async ssh(command: string, input?: Buffer, timeout = 120_000): Promise<string> {
		// The command goes through stdin, so a prompt reaches neither the process list nor an error message.
		const args = ['-F', this.#home.sshConfig, this.#name, input ? command : 'bash -s'];
		const child = exec('ssh', args, { timeout, maxBuffer: 1 << 28 });
		child.child.stdin?.end(input ?? `main() {\n${command}\n}\nmain </dev/null\n`);
		return (await child).stdout;
	}

	#devvm(args: string[], timeout = 30_000) {
		return this.#home.devvm(this.#slot, args, timeout);
	}
	async #allow(hosts: string[]): Promise<void> {
		for (const host of hosts) await this.#devvm(['network', 'allow', host]);
	}
	async #hostGit({ repo }: Run, args: string[]): Promise<string> {
		const env = { ...process.env, GIT_SSH_COMMAND: `ssh -F '${this.#home.sshConfig}'` };
		return (await exec('git', ['-C', repo, ...args], { env, timeout: 60_000 })).stdout;
	}
	async #pushToVm(run: Run, commit: string, branch: string): Promise<void> {
		// Unreadable after a killed VM? It holds nothing that the host does not have. Once per start of the VM,
		// because a large repository takes seconds.
		await this.ssh(
			`[ -e ${CHECKED} ] || { git --git-dir ~/save.git fsck --connectivity-only >/dev/null 2>&1 || { rm -rf ~/save.git; git init -q --bare ~/save.git; }; touch ${CHECKED}; }`,
		);
		await this.#hostGit(run, [
			'push',
			'-q',
			'-f',
			this.#remote(),
			`${commit}:refs/heads/${branch}`,
		]);
	}
	#remote = () => `${this.#name}:save.git`;
	#exportPath = (run: Run) => join(this.#home.saves, `${run.id}.tar.gz`);
	/** The command that ran when an attempt was interrupted. */
	#notePath = (run: Run) => join(this.#home.saves, `${run.id}.interrupted`);
	/** Holds the id of the run for which the VM is set up. */
	get #opened() {
		return `${this.#slot}.run`;
	}
}
