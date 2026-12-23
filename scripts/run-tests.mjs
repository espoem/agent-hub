import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';

const root = process.cwd();
const testDir = join(root, 'src', 'core');
// `node_modules` is commonly a symlink shared by every git worktree, so key the
// build cache by this checkout's root: a shared directory lets one worktree's
// rmSync delete another's freshly built test files mid-run.
const cacheKey = createHash('sha1').update(root).digest('hex').slice(0, 12);
const outDir = join(root, 'node_modules', '.cache', 'tests', cacheKey);

const requested = process.argv.slice(2).filter((arg) => !arg.startsWith('-'));
const testFiles =
	requested.length > 0
		? requested.map((f) => resolve(root, f))
		: readdirSync(testDir, { recursive: true })
				.filter((name) => name.endsWith('.test.ts'))
				.toSorted()
				.map((name) => join(testDir, name));

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

await build({
	entryPoints: testFiles,
	outdir: outDir,
	outbase: testDir,
	outExtension: { '.js': '.mjs' },
	bundle: true,
	platform: 'node',
	format: 'esm',
	target: 'node24',
	packages: 'external',
	sourcemap: false,
	banner: {
		js: "import { createRequire as __ahubCreateRequire } from 'node:module'; const require = __ahubCreateRequire(import.meta.url);",
	},
});

const builtFiles = readdirSync(outDir, { recursive: true })
	.filter((name) => name.endsWith('.test.mjs'))
	.toSorted()
	.map((name) => join(outDir, name));

const child = spawn(
	process.execPath,
	[
		'--test',
		// A hung test must fail fast instead of burning the CI job timeout.
		'--test-timeout=120000',
		...builtFiles,
	],
	{
		stdio: 'inherit',
		cwd: root,
		env: {
			...process.env,
			AGENT_HUB_DISABLE_LIVE_CATALOG_PROBE: process.env.AGENT_HUB_DISABLE_LIVE_CATALOG_PROBE ?? '1',
			// Tests must never open a real hub database: without this, any test that touches the singleton
			// store opens <checkout>/data/agent-hub.sqlite, which in the daemon's own checkout is the live DB
			// and would be migrated by the code under test.
			AGENT_HUB_DB: join(outDir, 'singleton.sqlite'),
			// The same for the VMs and saved sessions of the user.
			AGENT_HUB_VM_HOME: join(outDir, 'vm'),
		},
	},
);

child.on('exit', (code) => {
	process.exit(code ?? 1);
});
