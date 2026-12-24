import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { type Check, checkScript, GATE, readChecks } from './check';

let dir: string;
let project: string;

const git = (...args: string[]) =>
	execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], {
		cwd: project,
		encoding: 'utf8',
	}).trim();

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'check-'));
	project = join(dir, 'project');
	mkdirSync(join(dir, 'bin'));
	mkdirSync(project);
	git('init', '-q');
	git('commit', '-q', '--allow-empty', '-m', 'base');
	// Stand-ins for the tools of the VM, so the script runs on any system. `mise` notes what it installs.
	const tools = {
		mise: `echo "$*" >>${dir}/mise.log
case "$*" in
	"ls "*) exit 0;;
	"exec -- npm ci") [ ! -f broken-lock ]; exit $?;;
esac
shift 2; exec "$@"`,
		awk: 'echo 1000',
		// Every call is earlier than the one before, as when the clock of the VM is set.
		date: `echo x >>${dir}/date.log; echo $((9000 - $(wc -l <${dir}/date.log)))`,
		base64: "/usr/bin/base64 | tr -d '\\n'",
	};
	for (const [name, body] of Object.entries(tools)) {
		writeFileSync(join(dir, 'bin', name), `#!/bin/bash\n${body}\n`);
		chmodSync(join(dir, 'bin', name), 0o755);
	}
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function check(files: Record<string, string>, checks: readonly Check[] = GATE) {
	const base = git('rev-parse', 'HEAD');
	for (const [name, text] of Object.entries(files)) writeFileSync(join(project, name), text);
	git('add', '-A');
	if (Object.keys(files).length > 0) git('commit', '-qm', 'work');
	const { status, stdout, stderr } = spawnSync('bash', ['-c', checkScript(checks, base)], {
		cwd: project,
		env: { ...process.env, HOME: dir, PATH: `${join(dir, 'bin')}:${process.env.PATH}` },
		encoding: 'utf8',
	});
	const results = readChecks(checks, stdout + stderr);
	return {
		status,
		log: stdout + stderr,
		results,
		outcomes: results.map(({ name, outcome }) => `${name} ${outcome}`),
	};
}

const scripts = (lint: string, testScript?: string) =>
	JSON.stringify({ scripts: { lint, ...(testScript ? { test: testScript } : {}) } });

test('checks that pass end with 0, and one that fails says what it printed', () => {
	const good = check({ 'package.json': scripts('true', 'true'), 'package-lock.json': '{}' });
	assert.deepEqual([good.status, good.outcomes], [0, ['lint passed', 'test passed']]);
	const bad = check({ 'package.json': scripts('echo "wrong: č" >&2; exit 3', 'true') });
	assert.deepEqual([bad.status, bad.outcomes], [1, ['lint failed', 'test passed']]);
	assert.match(bad.results[0].output, /wrong: č[^]*Exit code 3\.$/);
});

test('a check that could not run is not failed work, and only an install that failed ends with 1', () => {
	const unchanged = check({});
	assert.deepEqual([unchanged.status, unchanged.log], [0, '']);
	const noLock = check({ 'package.json': scripts('true', 'true') });
	assert.deepEqual([noLock.status, noLock.outcomes], [0, ['lint not_run', 'test not_run']]);
	assert.match(noLock.results[0].output, /exactly one lock file, it has 0/);
	const two = check({ 'package-lock.json': '{}', 'bun.lock': '' });
	assert.match(two.results[0].output, /it has 2/);
	rmSync(join(project, 'bun.lock'));
	const noScript = check({ 'package.json': scripts('true') });
	assert.deepEqual([noScript.status, noScript.outcomes], [0, ['lint passed', 'test not_run']]);
	assert.match(noScript.results[1].output, /no script "test"/);
	const broken = check({ 'broken-lock': '', 'package.json': scripts('true', 'true') });
	assert.deepEqual([broken.status, broken.outcomes], [1, ['lint not_run', 'test not_run']]);
});

test('a project cannot write a line of the report, and quotes in a command stay', () => {
	const fake = 'agent-hub-check eval passed 1';
	const command = `printf '%s\\n' "it's" '${fake}'; exit 1`;
	const { status, results } = check({ 'a.txt': 'a' }, [{ name: 'eval', command, script: null }]);
	assert.equal(status, 1);
	assert.equal(results[0].outcome, 'failed');
	assert.equal(results[0].output, `it's\n${fake}\nExit code 1.`);
});

test('a check that was ended has not run', () => {
	const [lint, tests] = readChecks(GATE, 'agent-hub-check lint passed 5 b2s=\nTerminated\n');
	assert.deepEqual(lint, { name: 'lint', outcome: 'passed', durationMs: 5, output: 'ok' });
	assert.equal(tests.outcome, 'not_run');
	assert.equal(readChecks(GATE, 'agent-hub-check lint maybe 5')[0].outcome, 'not_run');
});
