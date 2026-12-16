import { isIP } from 'node:net';
import type { NextFunction, Request, Response } from 'express';

export interface LocalPerimeterPolicy {
	port: number;
	allowedHosts: ReadonlySet<string>;
	allowedOrigins: ReadonlySet<string>;
	allowsExternalHost: boolean;
}

export interface LocalPerimeterRequest {
	host?: string | string[];
	origin?: string | string[];
	method?: string;
	path?: string;
}

export interface LocalPerimeterDecision {
	ok: boolean;
	reason?: 'invalid_host' | 'invalid_origin';
}

const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '[::1]'] as const;

function normalizeHost(value: string): string {
	return value.trim().toLowerCase();
}

function addUrlToPolicy(rawUrl: string, hosts: Set<string> | null, origins: Set<string>): void {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl.trim());
	} catch {
		return;
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
	if (parsed.username || parsed.password) return;
	if (hosts && parsed.host) hosts.add(normalizeHost(parsed.host));
	if (parsed.origin !== 'null') origins.add(parsed.origin);
}

/**
 * Parses a bare exact `host[:port]` entry. Schemes, paths, credentials and
 * wildcards are rejected so operators cannot accidentally widen the perimeter.
 */
function parseExactHostEntry(raw: string): string | null {
	const trimmed = raw.trim().toLowerCase();
	if (!trimmed) return null;
	if (/[\s/?#@*\\]/.test(trimmed)) return null;
	if (trimmed.includes('://')) return null;
	let parsed: URL;
	try {
		parsed = new URL(`http://${trimmed}`);
	} catch {
		return null;
	}
	if (
		parsed.username
		|| parsed.password
		|| parsed.pathname !== '/'
		|| parsed.search
		|| parsed.hash
	) {
		return null;
	}
	const port = matchPort(trimmed);
	if (port !== undefined && Number(port) > 65535) return null;
	const hostname = normalizeHost(parsed.hostname);
	if (!hostname) return null;
	return port !== undefined ? `${hostname}:${port}` : hostname;
}

function matchPort(entry: string): string | undefined {
	return entry.match(/:(\d+)$/)?.[1];
}

/** Parses `AGENT_HUB_ALLOWED_HOSTS` into exact normalized `host[:port]` entries. */
export function parseAllowedHosts(raw: string | undefined): string[] {
	if (!raw) return [];
	const out: string[] = [];
	for (const part of raw.split(',')) {
		const parsed = parseExactHostEntry(part);
		if (parsed) out.push(parsed);
	}
	return out;
}

function addTrustedHost(hostEntry: string, hosts: Set<string>, origins: Set<string>): void {
	const host = normalizeHost(hostEntry);
	hosts.add(host);
	for (const scheme of ['http', 'https'] as const) {
		try {
			const parsed = new URL(`${scheme}://${host}`);
			if (parsed.username || parsed.password) continue;
			origins.add(parsed.origin);
		} catch {
			// ignore invalid host/scheme combination
		}
	}
}

function formatBindHostHost(bindHost: string): string | null {
	if (isWildcardBindHost(bindHost)) return null;
	const bare =
		bindHost.startsWith('[') && bindHost.endsWith(']') ? bindHost.slice(1, -1) : bindHost;
	const family = isIP(bare);
	if (family === 4) return bare;
	if (family === 6) return `[${bare}]`;
	return null;
}

export function isWildcardBindHost(host: string | undefined): boolean {
	if (!host) return false;
	const bare = host
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/g, '');
	return (
		bare === ''
		|| bare === '0.0.0.0'
		|| bare === '::'
		|| bare === '0:0:0:0:0:0:0:0'
		|| bare === '::ffff:0.0.0.0'
	);
}

export function parseAllowedOrigins(raw: string | undefined): string[] {
	if (!raw) return [];
	return raw
		.split(',')
		.map((entry) => entry.trim())
		.filter(Boolean);
}

/**
 * Builds the local HTTP perimeter allowlists from loopback, the bound port,
 * the explicit public URL, a concrete non-wildcard bind IP, and configured
 * extra hosts/origins. Wildcard binds add no host names; external hosts must
 * be named explicitly by `APP_URL` or `AGENT_HUB_ALLOWED_HOSTS`.
 */
export function createLocalPerimeterPolicy(input: {
	port: number;
	bindHost?: string;
	publicUrl?: string;
	allowedOrigins?: string[];
	allowedHosts?: string[];
}): LocalPerimeterPolicy {
	const hosts = new Set<string>();
	const origins = new Set<string>();
	for (const host of LOOPBACK_HOSTS) {
		hosts.add(`${host}:${input.port}`);
		origins.add(new URL(`http://${host}:${input.port}`).origin);
		if (input.port === 80) {
			hosts.add(host);
		}
	}
	if (input.publicUrl) {
		addUrlToPolicy(input.publicUrl, hosts, origins);
	}
	for (const host of input.allowedHosts ?? []) {
		const parsed = parseExactHostEntry(host);
		if (parsed) addTrustedHost(parsed, hosts, origins);
	}
	const concreteBind = formatBindHostHost(input.bindHost ?? '');
	if (concreteBind) {
		const bindEntry = `${concreteBind}:${input.port}`;
		hosts.add(bindEntry);
		origins.add(new URL(`http://${bindEntry}`).origin);
	}
	for (const origin of input.allowedOrigins ?? []) {
		if (!origin.trim()) continue;
		addUrlToPolicy(origin, null, origins);
	}

	let allowsExternalHost = false;
	for (const host of hosts) {
		const bare = host.replace(/:\d+$/, '');
		if (!LOOPBACK_HOSTS.includes(bare as (typeof LOOPBACK_HOSTS)[number])) {
			allowsExternalHost = true;
			break;
		}
	}
	return { port: input.port, allowedHosts: hosts, allowedOrigins: origins, allowsExternalHost };
}

function isSafePublicAssetPath(rawPath: string | undefined): boolean {
	if (!rawPath) return false;
	const pathname = rawPath.split('?')[0] ?? '';
	if (pathname === '/mcp-app.html') return true;
	if (pathname.includes('\\') || pathname.includes('%')) return false;
	if (!/^\/assets(?:\/[A-Za-z0-9._+-]+)+$/.test(pathname)) return false;
	const segments = pathname.split('/').slice(2);
	return segments.every((segment) => segment !== '.' && segment !== '..' && segment.length > 0);
}

export function evaluateLocalPerimeter(
	request: LocalPerimeterRequest,
	policy: LocalPerimeterPolicy,
): LocalPerimeterDecision {
	const rawHost = Array.isArray(request.host) ? request.host[0] : request.host;
	const host = typeof rawHost === 'string' ? normalizeHost(rawHost) : '';
	if (!host || !policy.allowedHosts.has(host)) {
		return { ok: false, reason: 'invalid_host' };
	}

	const rawOrigin = Array.isArray(request.origin) ? request.origin[0] : request.origin;
	if (typeof rawOrigin === 'string' && rawOrigin.trim() !== '') {
		const trimmed = rawOrigin.trim();
		if (trimmed.toLowerCase() === 'null') {
			const method = (request.method ?? '').toUpperCase();
			if ((method === 'GET' || method === 'HEAD') && isSafePublicAssetPath(request.path)) {
				return { ok: true };
			}
			return { ok: false, reason: 'invalid_origin' };
		}
		let origin: string;
		try {
			const parsed = new URL(trimmed);
			if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
				return { ok: false, reason: 'invalid_origin' };
			}
			origin = parsed.origin;
		} catch {
			return { ok: false, reason: 'invalid_origin' };
		}
		if (!policy.allowedOrigins.has(origin)) {
			return { ok: false, reason: 'invalid_origin' };
		}
	}
	return { ok: true };
}

/**
 * Express middleware implementing DNS-rebinding / cross-origin perimeter defense
 * before body parsing or any store access. Non-browser clients omit Origin and
 * are admitted by Host validation alone; any present Origin must be allowlisted.
 * Opaque (`null`) origins are admitted only for public MCP App static assets.
 */
export function createLocalPerimeterGuard(
	policy: LocalPerimeterPolicy,
): (req: Request, res: Response, next: NextFunction) => void {
	return (req, res, next) => {
		const decision = evaluateLocalPerimeter(
			{
				host: req.headers.host,
				origin: req.headers.origin,
				method: req.method,
				path: req.path,
			},
			policy,
		);
		if (!decision.ok) {
			res.status(403).json({
				error:
					decision.reason === 'invalid_origin'
						? 'Forbidden origin for local Agent Hub.'
						: 'Forbidden host for local Agent Hub.',
				code: 'LOCAL_PERIMETER_DENIED',
			});
			return;
		}
		next();
	};
}

const CORS_ALLOWED_METHODS = 'GET, POST, PUT, PATCH, DELETE, OPTIONS';
const CORS_ALLOWED_HEADERS =
	'Authorization, Content-Type, Accept, If-None-Match, X-Agent-Hub-Run-Token, MCP-Protocol-Version, Mcp-Session-Id, Last-Event-ID';

/**
 * Exact-match CORS/preflight for explicitly allowlisted origins. Null origins,
 * wildcards and credentials are never granted; static asset CORS remains owned
 * by the static asset middleware.
 */
export function createLocalCorsMiddleware(
	policy: LocalPerimeterPolicy,
): (req: Request, res: Response, next: NextFunction) => void {
	return (req, res, next) => {
		const rawOrigin = Array.isArray(req.headers.origin)
			? req.headers.origin[0]
			: req.headers.origin;
		if (typeof rawOrigin !== 'string' || rawOrigin.trim() === '') {
			next();
			return;
		}
		let origin: string;
		try {
			const parsed = new URL(rawOrigin.trim());
			if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
				next();
				return;
			}
			origin = parsed.origin;
		} catch {
			next();
			return;
		}
		if (!policy.allowedOrigins.has(origin)) {
			next();
			return;
		}
		res.setHeader('Access-Control-Allow-Origin', origin);
		res.setHeader('Vary', 'Origin');
		if (req.method === 'OPTIONS') {
			res.setHeader('Access-Control-Allow-Methods', CORS_ALLOWED_METHODS);
			res.setHeader('Access-Control-Allow-Headers', CORS_ALLOWED_HEADERS);
			res.status(204).end();
			return;
		}
		next();
	};
}
