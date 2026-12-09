import { spawn } from 'node:child_process';
import { join } from 'node:path';

const binDir = join(process.cwd(), 'node_modules', '.bin');
const ext = process.platform === 'win32' ? '.cmd' : '';

const tasks = [
	{ name: 'tsc', cmd: join(binDir, `tsc${ext}`), args: ['--noEmit'] },
	{ name: 'oxlint', cmd: join(binDir, `oxlint${ext}`), args: ['.'] },
	{ name: 'oxfmt', cmd: join(binDir, `oxfmt${ext}`), args: ['--check', '.'] },
];

const results = await Promise.all(
	tasks.map(
		(t) =>
			new Promise((resolve) => {
				const chunks = [];
				const child = spawn(t.cmd, t.args, {
					stdio: ['ignore', 'pipe', 'pipe'],
					env: process.env,
				});
				child.stdout.on('data', (d) => chunks.push(d));
				child.stderr.on('data', (d) => chunks.push(d));
				child.on('close', (code) => {
					resolve({
						name: t.name,
						code: code ?? 1,
						output: Buffer.concat(chunks).toString('utf8').trim(),
					});
				});
			}),
	),
);

let failed = false;
for (const r of results) {
	if (r.code !== 0) {
		failed = true;
		process.stderr.write(`\n[${r.name}] failed (exit ${r.code}):\n${r.output}\n`);
	} else if (r.output) {
		process.stdout.write(`[${r.name}] ${r.output.split('\n')[0]}\n`);
	}
}

if (failed) {
	process.exit(1);
}
