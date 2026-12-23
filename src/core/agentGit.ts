import { spawnSync } from 'node:child_process';

const FILTER_COMMAND = /^filter\.(.+)\.(clean|smudge|process)$/s;

/**
 * Environment for running git on a folder an agent could write to. Repository configuration can name
 * programs that git starts by itself: hooks, a file system monitor and content filters. A filter from the
 * user's own configuration (Git LFS) keeps working; one that the repository defines or redefines does not.
 */
export function agentGitEnv(dir: string): NodeJS.ProcessEnv {
	const listed = spawnSync('git', ['config', '--list', '--show-scope', '-z'], {
		cwd: dir,
		encoding: 'utf8',
		maxBuffer: 4 * 1024 * 1024,
	});
	// Printed as scope NUL key LF value NUL, from the lowest precedence to the highest.
	const fields = (listed.stdout ?? '').split('\0');
	const trusted = new Map<string, string>();
	const fromRepository = new Set<string>();
	for (let i = 0; i + 1 < fields.length; i += 2) {
		const [key, ...value] = fields[i + 1].split('\n');
		if (!FILTER_COMMAND.test(key)) continue;
		if (fields[i] === 'system' || fields[i] === 'global') trusted.set(key, value.join('\n'));
		else fromRepository.add(key);
	}

	const overrides: [string, string][] = [
		['core.hooksPath', '/dev/null'],
		['core.fsmonitor', 'false'],
	];
	for (const key of fromRepository) {
		overrides.push([key, trusted.get(key) ?? '']);
		const driver = FILTER_COMMAND.exec(key)?.[1];
		if (!trusted.has(key)) overrides.push([`filter.${driver}.required`, 'false']);
	}

	// Variables, not `-c key=value`: a driver name may itself contain "=".
	const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_COUNT: String(overrides.length) };
	overrides.forEach(([key, value], i) => {
		env[`GIT_CONFIG_KEY_${i}`] = key;
		env[`GIT_CONFIG_VALUE_${i}`] = value;
	});
	return env;
}
