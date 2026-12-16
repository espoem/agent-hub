import { randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { z } from 'zod';
import {
	pinnedFederationRequest,
	type FederationTransport,
	type ResolvedFederationAddress,
} from './federationTransport';
import type { FederationDispatchResult, FederationPeerHealth, FederationPeerRecord } from './types';

const ENV_VAR_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const BLOCKED_METADATA_HOSTS = new Set([
	'169.254.169.254',
	'metadata.google.internal',
	'metadata.goog',
	'100.100.100.200',
]);

const PRIVATE_IPV4_RANGES: ReadonlyArray<readonly [string, number]> = [
	['0.0.0.0', 8],
	['10.0.0.0', 8],
	['100.64.0.0', 10],
	['127.0.0.0', 8],
	['169.254.0.0', 16],
	['172.16.0.0', 12],
	['192.0.0.0', 24],
	['192.0.2.0', 24],
	['192.31.196.0', 24],
	['192.52.193.0', 24],
	['192.88.99.0', 24],
	['192.168.0.0', 16],
	['192.175.48.0', 24],
	['198.18.0.0', 15],
	['198.51.100.0', 24],
	['203.0.113.0', 24],
	['224.0.0.0', 4],
	['240.0.0.0', 4],
];
const PRIVATE_IPV6_RANGES: ReadonlyArray<readonly [string, number]> = [
	['::', 96],
	['::1', 128],
	['::ffff:0:0', 96],
	['::ffff:0:0:0', 96],
	['3ffe::', 16],
	['3fff::', 20],
	['64:ff9b::', 96],
	['64:ff9b:1::', 48],
	['100::', 64],
	['2001::', 23],
	['2001:db8::', 32],
	['2002::', 16],
	['fec0::', 10],
	['fc00::', 7],
	['fe80::', 10],
	['ff00::', 8],
];

const PRIVATE_IPV4_BLOCKLIST = new BlockList();
for (const [network, prefix] of PRIVATE_IPV4_RANGES) {
	PRIVATE_IPV4_BLOCKLIST.addSubnet(network, prefix, 'ipv4');
}
const PRIVATE_IPV6_BLOCKLIST = new BlockList();
for (const [network, prefix] of PRIVATE_IPV6_RANGES) {
	PRIVATE_IPV6_BLOCKLIST.addSubnet(network, prefix, 'ipv6');
}

export type FederationHostResolver = (
	hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

export interface ResolvedFederationEndpoint {
	url: URL;
	addresses: ResolvedFederationAddress[];
	deadlineAt: number;
}

const DEFAULT_FEDERATION_DNS_TIMEOUT_MS = 10_000;

async function defaultResolveHost(
	hostname: string,
): Promise<Array<{ address: string; family: number }>> {
	const results = await lookup(hostname, { all: true, verbatim: true });
	return results.map((entry) => ({ address: entry.address, family: entry.family }));
}

function stripIpv6Brackets(hostname: string): string {
	return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

function isLoopbackHost(hostname: string): boolean {
	const h = hostname.toLowerCase();
	return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

function isLoopbackIpv4(address: string): boolean {
	const parts = address.split('.').map((part) => Number(part));
	return parts.length === 4 && parts[0] === 127;
}

function resolveWithDeadline<T>(
	promise: Promise<T>,
	deadlineAt: number,
	label: string,
): Promise<T> {
	const remaining = deadlineAt - Date.now();
	if (remaining <= 0) {
		return Promise.reject(new Error(`${label} timed out before starting.`));
	}
	let timer: NodeJS.Timeout | undefined;
	return Promise.race([
		promise,
		new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => {
				reject(new Error(`${label} timed out after the request budget.`));
			}, remaining);
			timer.unref?.();
		}),
	]).finally(() => {
		if (timer) clearTimeout(timer);
	});
}

/**
 * Returns true when an IP address is in a private, loopback, link-local, CGNAT,
 * multicast or otherwise reserved range. Loopback is optionally admitted for
 * explicitly configured local peers; DNS resolution always passes allowLoopback=false.
 */
export function isBlockedFederationAddress(
	address: string,
	opts: { allowLoopback?: boolean } = {},
): boolean {
	const clean = address.trim().toLowerCase();
	const bare = clean.startsWith('[') && clean.endsWith(']') ? clean.slice(1, -1) : clean;
	const mappedIpv4 = bare.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
	if (mappedIpv4?.[1]) {
		return isBlockedFederationAddress(mappedIpv4[1], opts);
	}
	const family = isIP(bare);
	if (family === 4) {
		if (opts.allowLoopback && isLoopbackIpv4(bare)) return false;
		return PRIVATE_IPV4_BLOCKLIST.check(bare, 'ipv4');
	}
	if (family === 6) {
		if (opts.allowLoopback && bare === '::1') return false;
		return PRIVATE_IPV6_BLOCKLIST.check(bare, 'ipv6');
	}
	return true;
}

/**
 * Validates a remote A2A peer URL against SSRF and insecure transport:
 * - Only http/https schemes allowed
 * - Cloud metadata IPs/hostnames and private/reserved IP literals are blocked
 * - Plain HTTP is permitted strictly for loopback (127.0.0.1 / localhost / ::1)
 * - Remote hosts must use HTTPS
 */
export function assertSafeFederationUrl(rawUrl: string): URL {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl.trim());
	} catch {
		throw new Error('Invalid remote A2A hub URL.');
	}

	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		throw new Error('Federated A2A hub must use https:// (or http:// for localhost).');
	}

	if (parsed.username || parsed.password) {
		throw new Error('URL must not contain embedded credentials — use authEnvVar.');
	}

	const host = parsed.hostname.toLowerCase();
	if (BLOCKED_METADATA_HOSTS.has(host) || host.startsWith('169.254.')) {
		throw new Error('Target address falls within a forbidden cloud metadata range.');
	}

	const literalIp = stripIpv6Brackets(host);
	if (
		isIP(literalIp) !== 0
		&& isBlockedFederationAddress(literalIp, { allowLoopback: isLoopbackHost(host) })
	) {
		throw new Error(
			`Target address ${host} falls within a forbidden private, loopback or reserved range.`,
		);
	}

	if (parsed.protocol === 'http:' && !isLoopbackHost(host)) {
		throw new Error('Remote federated A2A hub outside localhost must use encrypted HTTPS.');
	}

	return parsed;
}

/**
 * Validates a remote A2A peer URL, resolves non-literal hostnames within the
 * shared deadline, and rejects any address in a private, loopback, link-local,
 * metadata or reserved range. Returns the validated addresses for socket pinning.
 */
export async function assertSafeFederationUrlResolved(
	rawUrl: string,
	opts: {
		resolveHost?: FederationHostResolver;
		deadlineAt?: number;
		timeoutMs?: number;
	} = {},
): Promise<ResolvedFederationEndpoint> {
	const deadlineAt =
		opts.deadlineAt ?? Date.now() + (opts.timeoutMs ?? DEFAULT_FEDERATION_DNS_TIMEOUT_MS);
	const parsed = assertSafeFederationUrl(rawUrl);
	const host = parsed.hostname.toLowerCase();
	const bareHost = stripIpv6Brackets(host);
	const literalFamily = isIP(bareHost);

	if (isLoopbackHost(host) || literalFamily !== 0) {
		if (literalFamily === 4) {
			return { url: parsed, addresses: [{ address: bareHost, family: 4 }], deadlineAt };
		}
		if (literalFamily === 6) {
			return { url: parsed, addresses: [{ address: bareHost, family: 6 }], deadlineAt };
		}
		if (host === 'localhost') {
			return { url: parsed, addresses: [{ address: '127.0.0.1', family: 4 }], deadlineAt };
		}
		return { url: parsed, addresses: [{ address: '::1', family: 6 }], deadlineAt };
	}

	const resolver = opts.resolveHost ?? defaultResolveHost;
	let addresses: Array<{ address: string; family: number }>;
	try {
		addresses = await resolveWithDeadline(
			resolver(bareHost),
			deadlineAt,
			`DNS resolution for federated A2A host "${bareHost}"`,
		);
	} catch (err) {
		throw new Error(
			`Failed to resolve federated A2A host "${bareHost}": ${err instanceof Error ? err.message : String(err)}`,
			{ cause: err },
		);
	}
	if (!Array.isArray(addresses) || addresses.length === 0) {
		throw new Error(`Federated A2A host "${bareHost}" resolved to no addresses.`);
	}
	const validated: ResolvedFederationAddress[] = [];
	for (const entry of addresses) {
		if (!entry || typeof entry.address !== 'string' || !entry.address.trim()) {
			throw new Error(`Federated A2A host "${bareHost}" returned an invalid DNS address.`);
		}
		if (isBlockedFederationAddress(entry.address, { allowLoopback: false })) {
			throw new Error(
				`Target host "${bareHost}" resolves to forbidden private/reserved address ${entry.address}.`,
			);
		}
		const family = entry.family === 6 || entry.family === 4 ? entry.family : isIP(entry.address);
		if (family !== 4 && family !== 6) {
			throw new Error(`Federated A2A host "${bareHost}" returned an invalid DNS family.`);
		}
		validated.push({ address: entry.address, family });
	}
	return { url: parsed, addresses: validated, deadlineAt };
}

export const FederationPeerInputSchema = z
	.object({
		id: z
			.string()
			.trim()
			.regex(
				/^[a-z0-9][a-z0-9_-]{1,47}$/i,
				'Peer ID may only contain letters, digits, hyphens, and underscores.',
			)
			.optional(),
		name: z.string().trim().min(2).max(100),
		url: z
			.string()
			.trim()
			.min(8)
			.max(240)
			.refine((v) => {
				try {
					assertSafeFederationUrl(v);
					return true;
				} catch {
					return false;
				}
			}, 'URL must be safe HTTPS (or localhost HTTP) without metadata addresses or credentials.'),
		roles: z
			.array(z.string().trim().min(1).max(48))
			.min(1)
			.max(12)
			.default(['scout', 'implementer']),
		authMode: z.enum(['none', 'bearer', 'mtls']).default('none'),
		authEnvVar: z
			.string()
			.trim()
			.nullable()
			.optional()
			.transform((v) => (v && v.length > 0 ? v : null))
			.refine(
				(v) => v === null || ENV_VAR_NAME_RE.test(v),
				'authEnvVar must be an environment variable name (e.g. REMOTE_HUB_TOKEN), not the token itself.',
			),
		enabled: z.boolean().default(true),
		timeoutMs: z.number().int().min(1500).max(60000).default(12000),
	})
	.refine((data) => data.authMode !== 'bearer' || Boolean(data.authEnvVar), {
		message: 'For "bearer" authentication mode, provide an environment variable name (authEnvVar).',
		path: ['authEnvVar'],
	});

function resolveAuthHeaders(peer: FederationPeerRecord): Record<string, string> {
	const headers: Record<string, string> = {
		Accept: 'application/json',
	};
	if (peer.authMode === 'bearer' && peer.authEnvVar) {
		const token = process.env[peer.authEnvVar]?.trim();
		if (token) {
			headers.Authorization = `Bearer ${token}`;
		}
	}
	return headers;
}

/**
 * Probes a remote Agent Hub peer via standard A2A discovery endpoint `/.well-known/agent-card.json`.
 */
export async function probeFederationPeer(
	peer: FederationPeerRecord,
	opts: {
		resolveHost?: FederationHostResolver;
		transport?: FederationTransport;
		timeoutMs?: number;
	} = {},
): Promise<FederationPeerHealth> {
	const started = Date.now();
	const checkedAt = new Date().toISOString();
	const timeoutMs = Math.min(opts.timeoutMs ?? peer.timeoutMs, 5000);
	const deadlineAt = started + timeoutMs;
	const transport = opts.transport ?? pinnedFederationRequest;

	try {
		const endpoint = await assertSafeFederationUrlResolved(peer.url, {
			resolveHost: opts.resolveHost,
			deadlineAt,
		});
		const base = endpoint.url.toString().replace(/\/+$/, '');
		const res = await transport({
			url: new URL(`${base}/.well-known/agent-card.json`),
			method: 'GET',
			headers: resolveAuthHeaders(peer),
			addresses: endpoint.addresses,
			deadlineAt,
		});
		const latencyMs = Date.now() - started;

		if (res.status < 200 || res.status >= 300) {
			return {
				peerId: peer.id,
				status: res.status >= 500 ? 'degraded' : 'unreachable',
				latencyMs,
				agentCardName: null,
				skillsCount: 0,
				error: `HTTP ${res.status} while reading Agent Card.`,
				checkedAt,
			};
		}

		const card = JSON.parse(res.text) as { name?: unknown; skills?: unknown };
		const agentCardName = typeof card.name === 'string' ? card.name : peer.name;
		const skillsCount = Array.isArray(card.skills) ? card.skills.length : 0;

		return {
			peerId: peer.id,
			status: 'healthy',
			latencyMs,
			agentCardName,
			skillsCount,
			error: null,
			checkedAt,
		};
	} catch (err) {
		return {
			peerId: peer.id,
			status: 'unreachable',
			latencyMs: Date.now() - started,
			agentCardName: null,
			skillsCount: 0,
			error: err instanceof Error ? err.message : String(err),
			checkedAt,
		};
	}
}

function extractA2AText(payload: unknown): { taskId: string | null; text: string } {
	if (!payload || typeof payload !== 'object') {
		return { taskId: null, text: '' };
	}
	const obj = payload as Record<string, unknown>;
	const result = (obj.result ?? obj) as Record<string, unknown>;
	const taskId = typeof result.id === 'string' ? result.id : null;

	const parts: string[] = [];
	const artifacts = Array.isArray(result.artifacts) ? result.artifacts : [];
	for (const art of artifacts) {
		if (!art || typeof art !== 'object') continue;
		const artParts = Array.isArray((art as Record<string, unknown>).parts)
			? ((art as Record<string, unknown>).parts as Array<Record<string, unknown>>)
			: [];
		for (const p of artParts) {
			if (typeof p.text === 'string' && p.text.trim()) {
				parts.push(p.text.trim());
			}
		}
	}

	if (parts.length === 0 && result.status && typeof result.status === 'object') {
		const statusMsg = (result.status as Record<string, unknown>).message as
			| Record<string, unknown>
			| undefined;
		const msgParts = Array.isArray(statusMsg?.parts)
			? (statusMsg.parts as Array<Record<string, unknown>>)
			: [];
		for (const p of msgParts) {
			if (typeof p.text === 'string' && p.text.trim()) {
				parts.push(p.text.trim());
			}
		}
	}

	return {
		taskId,
		text: parts.join('\n\n') || JSON.stringify(result).slice(0, 600),
	};
}

/**
 * Delegates an A2A JSON-RPC `tasks/send` call to a remote federated Agent Hub peer.
 * On transport/auth/HTTP failure, calls the provided local fallback executor so work never stalls.
 */
export async function dispatchToFederationPeer(
	peer: FederationPeerRecord,
	req: {
		role: string;
		prompt: string;
		contextId: string;
	},
	opts: {
		resolveHost?: FederationHostResolver;
		transport?: FederationTransport;
		timeoutMs?: number;
		localFallback?: () => Promise<{ ok: boolean; text: string; handledBy?: string }>;
	} = {},
): Promise<FederationDispatchResult> {
	const transport = opts.transport ?? pinnedFederationRequest;
	const started = Date.now();
	const timeoutMs = opts.timeoutMs ?? peer.timeoutMs;
	const deadlineAt = started + timeoutMs;

	try {
		const endpoint = await assertSafeFederationUrlResolved(peer.url, {
			resolveHost: opts.resolveHost,
			deadlineAt,
		});
		const base = endpoint.url.toString().replace(/\/+$/, '');
		const headers: Record<string, string> = {
			...resolveAuthHeaders(peer),
			'Content-Type': 'application/json',
		};

		if (peer.authMode === 'bearer' && peer.authEnvVar && !headers.Authorization) {
			throw new Error(
				`Environment variable "${peer.authEnvVar}" is not set — cannot authenticate Bearer request to "${peer.name}".`,
			);
		}

		const rpcBody = {
			jsonrpc: '2.0',
			id: `fed-${randomUUID().slice(0, 8)}`,
			method: 'tasks/send',
			params: {
				id: `remote-${randomUUID().slice(0, 8)}`,
				sessionId: req.contextId,
				metadata: {
					role: req.role,
					federatedFrom: 'local-agent-hub',
				},
				message: {
					role: 'user',
					parts: [{ type: 'text', text: req.prompt }],
				},
			},
		};

		const res = await transport({
			url: new URL(`${base}/a2a`),
			method: 'POST',
			headers,
			body: JSON.stringify(rpcBody),
			addresses: endpoint.addresses,
			deadlineAt,
		});

		const latencyMs = Date.now() - started;
		if (res.status < 200 || res.status >= 300) {
			throw new Error(`Remote peer returned HTTP ${res.status}.`);
		}

		const json = JSON.parse(res.text) as Record<string, unknown>;
		if (json.error && typeof json.error === 'object') {
			const errMsg = String((json.error as Record<string, unknown>).message ?? 'A2A RPC error');
			throw new Error(errMsg);
		}

		const parsed = extractA2AText(json);
		return {
			ok: true,
			delegatedTo: 'remote-peer',
			peerId: peer.id,
			peerName: peer.name,
			remoteTaskId: parsed.taskId,
			latencyMs,
			outputText: parsed.text,
		};
	} catch (err) {
		const reason = err instanceof Error ? err.message : String(err);
		if (opts.localFallback) {
			const fb = await opts.localFallback();
			return {
				ok: fb.ok,
				delegatedTo: 'local-fallback',
				peerId: peer.id,
				peerName: peer.name,
				remoteTaskId: null,
				latencyMs: Date.now() - started,
				outputText: fb.text,
				fallbackReason: reason,
			};
		}
		return {
			ok: false,
			delegatedTo: 'remote-peer',
			peerId: peer.id,
			peerName: peer.name,
			remoteTaskId: null,
			latencyMs: Date.now() - started,
			outputText: '',
			fallbackReason: reason,
		};
	}
}
