import { chmodSync, copyFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = resolve(rootDir, 'dist-server');

mkdirSync(resolve(outDir, 'config'), { recursive: true });
copyFileSync(resolve(rootDir, 'config/mcp-lock.json'), resolve(outDir, 'config/mcp-lock.json'));

const entryPoints = {
	server: 'server.ts',
	cli: 'src/cli/hub.ts',
	'safe-agent': 'src/cli/safe.ts',
};
await Promise.all(
	Object.entries(entryPoints).map(([name, source]) =>
		build({
			entryPoints: [resolve(rootDir, source)],
			outfile: resolve(outDir, `${name}.mjs`),
			bundle: true,
			platform: 'node',
			format: 'esm',
			target: 'node22',
			packages: 'external',
			sourcemap: true,
			logLevel: 'info',
		}),
	),
);

for (const name of ['cli', 'safe-agent']) chmodSync(resolve(outDir, `${name}.mjs`), 0o755);
