import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';

const root = process.cwd();
const testDir = join(root, 'src', 'core');
const outDir = join(root, 'node_modules', '.cache', 'tests');

const requested = process.argv.slice(2).filter((arg) => !arg.startsWith('-'));
const testFiles =
	requested.length > 0
		? requested.map((f) => resolve(root, f))
		: readdirSync(testDir)
				.filter((name) => name.endsWith('.test.ts'))
				.toSorted()
				.map((name) => join(testDir, name));

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

await build({
	entryPoints: testFiles,
	outdir: outDir,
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

const builtFiles = readdirSync(outDir)
	.filter((name) => name.endsWith('.test.mjs'))
	.toSorted()
	.map((name) => join(outDir, name));

const child = spawn(process.execPath, ['--test', ...builtFiles], {
	stdio: 'inherit',
	cwd: root,
	env: {
		...process.env,
		AGENT_HUB_DISABLE_LIVE_CATALOG_PROBE: process.env.AGENT_HUB_DISABLE_LIVE_CATALOG_PROBE ?? '1',
	},
});

child.on('exit', (code) => {
	process.exit(code ?? 1);
});
