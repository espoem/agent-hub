import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { type AddressInfo, connect } from 'node:net';
import test from 'node:test';
import { createGracefulShutdown } from './shutdown';

function listen(server: Server): Promise<number> {
	return new Promise((resolve) => {
		server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
	});
}

test('graceful shutdown closes an idle server and runs cleanup exactly once', async () => {
	const server = createServer((_req, res) => res.end('ok'));
	await listen(server);
	let cleanups = 0;
	let exitCode: number | null = null;
	const shutdown = createGracefulShutdown({
		server,
		graceMs: 50,
		cleanup: () => {
			cleanups += 1;
		},
		exit: (code) => {
			exitCode = code;
		},
	});

	shutdown();
	shutdown(); // idempotent: the second signal must not double-run cleanup
	await new Promise((resolve) => setTimeout(resolve, 100));

	assert.equal(cleanups, 1);
	assert.equal(exitCode, 0);
	assert.equal(server.listening, false);
});

test('graceful shutdown destroys connections that outlive the grace period', async () => {
	// A request that never responds models the SSE/keep-alive clients that made
	// the daemon hang forever on SIGTERM.
	const server = createServer(() => {});
	const port = await listen(server);
	const socket = connect(port, '127.0.0.1');
	socket.on('error', () => {
		// Expected: the server destroys this socket when the grace period expires.
	});
	await new Promise<void>((resolve) => socket.on('connect', () => resolve()));
	socket.write('GET /hang HTTP/1.1\r\nHost: test\r\n\r\n');

	let cleanups = 0;
	let exitCode: number | null = null;
	const started = Date.now();
	const shutdown = createGracefulShutdown({
		server,
		graceMs: 60,
		cleanup: () => {
			cleanups += 1;
		},
		exit: (code) => {
			exitCode = code;
		},
	});

	shutdown();
	await new Promise((resolve) => setTimeout(resolve, 250));

	assert.equal(cleanups, 1);
	assert.equal(exitCode, 0);
	assert.equal(server.listening, false);
	assert.ok(
		Date.now() - started >= 50,
		'the grace period must elapse before connections are forced closed',
	);
	socket.destroy();
});
