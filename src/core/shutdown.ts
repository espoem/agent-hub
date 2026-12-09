import type { Server } from 'node:http';

export interface GracefulShutdownOptions {
	server: Pick<Server, 'close' | 'closeAllConnections' | 'closeIdleConnections'>;
	/** Runs exactly once, after connections have drained or been destroyed. */
	cleanup: () => void;
	/** How long in-flight requests get before remaining sockets are destroyed. */
	graceMs?: number;
	exit?: (code: number) => void;
}

/**
 * Builds an idempotent shutdown handler: stop accepting connections, let
 * in-flight work drain for `graceMs`, then destroy whatever remains and run
 * cleanup exactly once. Plain `server.close()` never completes while an SSE
 * stream or keep-alive client is connected, which is the daemon hang this
 * replaces.
 */
export function createGracefulShutdown(opts: GracefulShutdownOptions): () => void {
	const graceMs = opts.graceMs ?? 3_000;
	const exit = opts.exit ?? ((code: number) => process.exit(code));
	let started = false;

	return () => {
		if (started) return;
		started = true;

		let finished = false;
		let timer: NodeJS.Timeout | undefined;
		const finish = () => {
			if (finished) return;
			finished = true;
			if (timer) clearTimeout(timer);
			try {
				opts.cleanup();
			} finally {
				exit(0);
			}
		};

		timer = setTimeout(() => {
			opts.server.closeAllConnections();
			finish();
		}, graceMs);
		opts.server.close(() => finish());
		opts.server.closeIdleConnections();
	};
}
