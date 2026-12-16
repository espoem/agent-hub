import { request as httpRequest, type RequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';

export interface ResolvedFederationAddress {
	address: string;
	family: number;
}

export interface PinnedFederationRequest {
	url: URL;
	method: 'GET' | 'POST';
	headers: Record<string, string>;
	body?: string;
	addresses: ReadonlyArray<ResolvedFederationAddress>;
	deadlineAt: number;
	maxBodyBytes?: number;
}

export interface PinnedFederationResponse {
	status: number;
	text: string;
}

export type FederationTransport = (
	request: PinnedFederationRequest,
) => Promise<PinnedFederationResponse>;

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

function stripIpv6Brackets(hostname: string): string {
	return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

/**
 * Dependency-free HTTP(S) request bound to prevalidated DNS addresses.
 * - The socket lookup returns only pinned addresses; DNS is never re-resolved.
 * - Redirects are rejected without following or forwarding headers.
 * - DNS, connect, headers, and body share one absolute deadline.
 * - Response body size is capped before JSON parsing.
 */
export const pinnedFederationRequest: FederationTransport = async (input) => {
	const remaining = input.deadlineAt - Date.now();
	if (remaining <= 0) {
		throw new Error('Federated peer request timed out before DNS/connect started.');
	}
	if (!Array.isArray(input.addresses) || input.addresses.length === 0) {
		throw new Error('Federated peer request has no validated destination address.');
	}
	const maxBodyBytes = input.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
	const isHttps = input.url.protocol === 'https:';
	const hostname = stripIpv6Brackets(input.url.hostname.toLowerCase());
	const port = input.url.port ? Number(input.url.port) : isHttps ? 443 : 80;
	const path = `${input.url.pathname || '/'}${input.url.search}`;

	return await new Promise<PinnedFederationResponse>((resolve, reject) => {
		let settled = false;
		let timedOut = false;
		let activeRequest: ReturnType<typeof httpRequest> | null = null;
		const timer = setTimeout(() => {
			timedOut = true;
			activeRequest?.destroy();
			finishReject(new Error('Federated peer request exceeded its timeout budget.'));
		}, remaining);
		timer.unref?.();

		const finishResolve = (value: PinnedFederationResponse) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(value);
		};
		const finishReject = (err: unknown) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			reject(err);
		};

		const attempt = (index: number): void => {
			if (settled) return;
			if (timedOut) {
				finishReject(new Error('Federated peer request exceeded its timeout budget.'));
				return;
			}
			const selected = input.addresses[index];
			if (!selected) {
				finishReject(new Error('No validated destination address could be connected.'));
				return;
			}
			const lookup = ((
				_hostname: string,
				options: { all?: boolean } | number,
				callback: (...args: unknown[]) => void,
			) => {
				const all = typeof options === 'object' && options !== null && Boolean(options.all);
				if (all) {
					callback(null, [{ address: selected.address, family: selected.family }]);
				} else {
					callback(null, selected.address, selected.family);
				}
			}) as NonNullable<RequestOptions['lookup']>;

			const headers: Record<string, string> = {
				...input.headers,
				Host: input.url.host,
			};
			if (input.body !== undefined) {
				headers['Content-Length'] = String(Buffer.byteLength(input.body, 'utf8'));
			}
			const options: RequestOptions = {
				protocol: input.url.protocol,
				hostname,
				port,
				path,
				method: input.method,
				headers,
				agent: false,
				lookup,
				...(isHttps ? { servername: hostname } : {}),
			};

			const req = (isHttps ? httpsRequest : httpRequest)(options, (res) => {
				const status = res.statusCode ?? 0;
				if (status >= 300 && status < 400) {
					res.resume();
					res.destroy();
					finishReject(
						new Error(
							`Remote peer returned redirect HTTP ${status}; redirects are not permitted; configure the final peer URL.`,
						),
					);
					return;
				}
				const chunks: Buffer[] = [];
				let total = 0;
				res.on('data', (chunk: Buffer | string) => {
					const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
					total += buf.length;
					if (total > maxBodyBytes) {
						res.destroy();
						finishReject(new Error(`Remote peer response body exceeded ${maxBodyBytes} bytes.`));
						return;
					}
					chunks.push(buf);
				});
				res.on('end', () => {
					finishResolve({ status, text: Buffer.concat(chunks).toString('utf8') });
				});
				res.on('error', (err) => {
					finishReject(
						timedOut ? new Error('Federated peer request exceeded its timeout budget.') : err,
					);
				});
			});
			activeRequest = req;

			req.on('error', (err) => {
				if (settled) return;
				if (timedOut) {
					finishReject(new Error('Federated peer request exceeded its timeout budget.'));
					return;
				}
				if (index + 1 < input.addresses.length) {
					attempt(index + 1);
					return;
				}
				finishReject(err);
			});
			if (input.body !== undefined) {
				req.write(input.body);
			}
			req.end();
		};

		attempt(0);
	});
};
