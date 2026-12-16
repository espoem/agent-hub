import { chmodSync, copyFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = resolve(rootDir, 'dist-server');

mkdirSync(resolve(outDir, 'config'), { recursive: true });
copyFileSync(resolve(rootDir, 'config/mcp-lock.json'), resolve(outDir, 'config/mcp-lock.json'));

await Promise.all([
	build({
		entryPoints: [resolve(rootDir, 'server.ts')],
		outfile: resolve(outDir, 'server.mjs'),
		bundle: true,
		platform: 'node',
		format: 'esm',
		target: 'node22',
		packages: 'external',
		sourcemap: true,
		logLevel: 'info',
	}),
	build({
		entryPoints: [resolve(rootDir, 'src/cli/hub.ts')],
		outfile: resolve(outDir, 'cli.mjs'),
		bundle: true,
		platform: 'node',
		format: 'esm',
		target: 'node22',
		packages: 'external',
		sourcemap: true,
		logLevel: 'info',
	}),
]);

chmodSync(resolve(outDir, 'cli.mjs'), 0o755);
