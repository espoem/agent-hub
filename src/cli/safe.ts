#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { isSafeCli, SAFE_CLIS, safeLaunch } from '../core/safeLaunch';

const USAGE = `Usage: safe-<cli> [arguments of the CLI]
       safe-agent <cli> ...
CLIs: ${SAFE_CLIS.join(', ')}

Runs the CLI in cplt, or in srt when cplt fails its test. Without a working sandbox it does not start.
Paths and local ports to open for the agent belong to ~/.agent-hub/supervised.json, for example:
{ "allowRead": ["~/dev/my-extension"], "localPorts": [3000] }`;

async function main(): Promise<number> {
	const args = process.argv.slice(2);
	const name = basename(process.argv[1]).replace(/\.[cm]?[jt]s$/, '');
	const cli = name.startsWith('safe-') && name !== 'safe-agent' ? name.slice(5) : args.shift();
	if (!cli || !isSafeCli(cli)) throw new Error(USAGE);

	const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
	return safeLaunch({
		cli,
		args,
		project: realpathSync((top.status === 0 && top.stdout.trim()) || process.cwd()),
		// Not AGENT_HUB_HOME: a hub started from its checkout sets that to the checkout and would miss the runs.
		stateDir: process.env.AGENT_HUB_SUPERVISED_DIR?.trim() || join(homedir(), '.agent-hub'),
	});
}

main().then(
	(code) => {
		process.exitCode = code;
	},
	(err: unknown) => {
		console.error(err instanceof Error ? err.message : String(err));
		process.exitCode = 1;
	},
);
