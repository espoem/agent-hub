import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import express from 'express';
import { mountA2aRoutes } from '../transports/a2aHttp';
import { loadConfig, store } from './store';
import { reviewPendingTaskPatch } from './taskService';

let server: Server;
let url: string;

before(async () => {
	const app = express();
	app.use(express.json());
	mountA2aRoutes(app, 'http://127.0.0.1:3000');
	server = createServer(app);
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/a2a`;
});

after(() => {
	server.closeAllConnections();
	server.close();
});

async function call(method: string, params: Record<string, unknown>) {
	const response = await fetch(url, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
	});
	return (await response.json()) as {
		error?: { code: number };
		result?: { status: { state: string } };
	};
}

function saveWaitingTask(id: string): void {
	const diff = 'diff --git a/a.ts b/a.ts';
	store.saveTask({
		id,
		contextId: id,
		state: 'input-required',
		role: 'implementer',
		sourceHarness: 'a2a',
		handledBy: null,
		outputText: '',
		diffText: diff,
		statusText: '',
		pending: {
			workDir: `/tmp/agent-hub-ws/${id}`,
			repoDir: process.cwd(),
			mode: 'virtual',
			isGit: false,
			diff,
			changedFiles: ['a.ts'],
			req: { agent: 'local-simulator', prompt: 'work', contextId: id, role: 'scout' },
		},
		history: [],
		updatedAt: new Date().toISOString(),
	});
}

const reject = (id: string) =>
	reviewPendingTaskPatch(store, loadConfig(), id, { action: 'reject', actorHarness: 'ui' });

test('a finished task cannot be canceled', async () => {
	saveWaitingTask('a2a-finished');
	await call('tasks/get', { id: 'a2a-finished' });
	store.saveTask({ ...store.getTask('a2a-finished')!, state: 'completed', pending: null });

	assert.equal((await call('tasks/cancel', { id: 'a2a-finished' })).error?.code, -32002);
	assert.equal(store.getTask('a2a-finished')?.state, 'completed');
});

test('a waiting task can be canceled', async () => {
	saveWaitingTask('a2a-waiting');
	const reply = await call('tasks/cancel', { id: 'a2a-waiting' });
	assert.equal(reply.result?.status.state, 'canceled');
});

test('reports the decision when a patch was rejected during its revision', async () => {
	const id = 'a2a-revised';
	saveWaitingTask(id);
	let decision: Promise<unknown> | undefined;
	const stop = store.onEvent((event) => {
		if (event.contextId !== id) return;
		// The first event of the revision: it has started and has not ended.
		stop();
		decision = reject(id);
	});
	const reply = await call('message/send', {
		message: { role: 'user', taskId: id, parts: [{ kind: 'text', text: 'make it shorter' }] },
	});
	await decision;

	assert.ok(decision, 'the revision reported nothing');
	assert.equal(reply.result?.status.state, 'canceled');
	assert.equal(store.getTask(id)?.state, 'canceled');
});
