/** A hub of its own for the scripts that try it out. It shares nothing with the hub the user works with. */
import { execFileSync, spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export const CHECKOUT = resolve(import.meta.dirname, '..', '..');
export const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

const args = (...rest: string[]) => [
	...process.execArgv,
	join(CHECKOUT, 'src', 'cli', 'hub.ts'),
	...rest,
];

/** `root` holds `config/agents.json` and gets everything the hub writes. */
export function hubIn(root: string, port: string) {
	const env = {
		...process.env,
		AGENT_HUB_HOME: root,
		AGENT_HUB_CONFIG: join(root, 'config', 'agents.json'),
		AGENT_HUB_DB: join(root, 'hub.sqlite'),
		AGENT_HUB_LOCK: join(root, 'hub.lock'),
		AGENT_HUB_SUPERVISED_DIR: root,
		AGENT_HUB_VM_HOME: process.env.AGENT_HUB_VM_HOME ?? join(root, 'vm'),
		AGENT_HUB_PORT: port,
		AGENT_HUB_HOST: '127.0.0.1',
		AGENT_HUB_URL: `http://127.0.0.1:${port}`,
		AGENT_HUB_TOKEN: '',
	};
	const log = createWriteStream(join(root, 'hub.log'));
	return {
		env,
		command: (...rest: string[]) =>
			execFileSync(process.execPath, args(...rest), { cwd: root, env }),
		async startHub() {
			const hub = spawn(process.execPath, args('--http'), { cwd: root, env });
			hub.stderr.pipe(log, { end: false });
			hub.stdout.pipe(log, { end: false });
			for (let left = 60; left > 0; left--) {
				await pause(500);
				const client = new Client({ name: 'hub-scripts', version: '1.0.0' });
				const transport = new StreamableHTTPClientTransport(new URL(`${env.AGENT_HUB_URL}/mcp`));
				const connected = await client.connect(transport).then(
					() => true,
					() => false,
				);
				if (connected) return { hub, client };
			}
			hub.kill();
			throw new Error('The hub did not start.');
		},
	};
}

/** State and changes of a task when it ends, as an MCP client sees them. */
export async function endOf(
	client: Client,
	taskId: string,
	{ pollMs, giveUpMs }: { pollMs: number; giveUpMs: number },
) {
	const until = Date.now() + giveUpMs;
	for (;;) {
		const { structuredContent } = await client.callTool({
			name: 'task_inspect',
			arguments: { task_id: taskId, include_diff: true },
		});
		const { state, diff } = structuredContent as { state: string; diff?: { rawDiff: string } };
		if ((state !== 'working' && state !== 'submitted') || Date.now() > until)
			return { state, diff: diff?.rawDiff ?? '' };
		await pause(pollMs);
	}
}
