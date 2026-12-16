import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPackageRoot } from './daemon';

export const MCP_TOOL_LOCK_VERSION = 2;
export const MCP_TOOL_LOCK_DOMAIN = 'hub-mcp-tool-lock:v2:';
export const MCP_TOOL_LOCK_FILE = 'config/mcp-lock.json';

export interface McpToolLockEntry {
	definitionSha256: string;
}

export interface McpToolLockManifest {
	version: 2;
	domain: string;
	tools: Record<string, McpToolLockEntry>;
}

export type McpToolLockErrorCode =
	| 'MCP_TOOL_LOCK_INVALID'
	| 'UNAPPROVED_MCP_TOOL'
	| 'MCP_SCHEMA_HASH_MISMATCH';

export class McpToolLockError extends Error {
	readonly code: McpToolLockErrorCode;

	constructor(code: McpToolLockErrorCode, message: string) {
		super(message);
		this.name = 'McpToolLockError';
		this.code = code;
	}
}

function canonicalizeValue(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonicalizeValue);
	if (value && typeof value === 'object') {
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value as Record<string, unknown>).toSorted()) {
			out[key] = canonicalizeValue((value as Record<string, unknown>)[key]);
		}
		return out;
	}
	return value;
}

/** Deterministic JSON serialization used for tool-definition lock hashing. */
export function canonicalizeJson(value: unknown): string {
	return JSON.stringify(canonicalizeValue(value));
}

/** Canonical SHA-256 with an optional domain-separation prefix. */
export function canonicalSha256(value: unknown, domain = ''): string {
	return createHash('sha256')
		.update(`${domain}${canonicalizeJson(value)}`, 'utf8')
		.digest('hex');
}

function extractToolName(tool: unknown): string | null {
	if (!tool || typeof tool !== 'object' || Array.isArray(tool)) return null;
	const name = (tool as { name?: unknown }).name;
	return typeof name === 'string' && name.trim().length > 0 ? name : null;
}

/**
 * Computes the locked SHA-256 digest of the complete SDK-advertised tool
 * definition (`name`, `title`, `description`, `inputSchema`, `outputSchema`,
 * `annotations`, `execution`, `_meta`, and any future fields). The input must be
 * the exact object emitted by the SDK's `tools/list` handler.
 */
export function computeMcpToolDefinitionHash(tool: unknown): string {
	return canonicalSha256(tool, MCP_TOOL_LOCK_DOMAIN);
}

export function buildMcpToolLockManifest(tools: readonly unknown[]): McpToolLockManifest {
	const entries: Record<string, McpToolLockEntry> = {};
	for (const tool of tools) {
		const name = extractToolName(tool);
		if (!name) {
			throw new McpToolLockError(
				'MCP_TOOL_LOCK_INVALID',
				'Cannot pin an advertised MCP tool without a non-empty string name.',
			);
		}
		if (entries[name]) {
			throw new McpToolLockError(
				'MCP_TOOL_LOCK_INVALID',
				`Advertised MCP catalog contains duplicate tool "${name}".`,
			);
		}
		entries[name] = { definitionSha256: computeMcpToolDefinitionHash(tool) };
	}
	const sorted: Record<string, McpToolLockEntry> = {};
	for (const name of Object.keys(entries).toSorted()) {
		sorted[name] = entries[name]!;
	}
	return { version: 2, domain: MCP_TOOL_LOCK_DOMAIN, tools: sorted };
}

function resolveDefaultLockPathCandidates(): string[] {
	const here = dirname(fileURLToPath(import.meta.url));
	return [
		resolve(here, MCP_TOOL_LOCK_FILE),
		resolve(here, '..', MCP_TOOL_LOCK_FILE),
		resolve(here, '../..', MCP_TOOL_LOCK_FILE),
		resolve(getPackageRoot(), MCP_TOOL_LOCK_FILE),
	];
}

function resolveDefaultLockPath(): string {
	const candidates = resolveDefaultLockPathCandidates();
	for (const candidate of candidates) {
		if (existsSync(candidate)) return candidate;
	}
	throw new McpToolLockError(
		'MCP_TOOL_LOCK_INVALID',
		`MCP tool lockfile is missing; searched ${candidates.join(', ')}. Refusing to expose unpinned tools.`,
	);
}

export function loadMcpToolLock(lockPath?: string): McpToolLockManifest {
	const resolvedPath = lockPath ?? resolveDefaultLockPath();
	if (!existsSync(resolvedPath)) {
		throw new McpToolLockError(
			'MCP_TOOL_LOCK_INVALID',
			`MCP tool lockfile is missing at ${resolvedPath}; refusing to expose unpinned tools.`,
		);
	}
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(resolvedPath, 'utf8'));
	} catch (err) {
		throw new McpToolLockError(
			'MCP_TOOL_LOCK_INVALID',
			`MCP tool lockfile at ${resolvedPath} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		throw new McpToolLockError('MCP_TOOL_LOCK_INVALID', 'MCP tool lockfile must be a JSON object.');
	}
	const record = raw as Partial<McpToolLockManifest>;
	if (record.version !== MCP_TOOL_LOCK_VERSION || record.domain !== MCP_TOOL_LOCK_DOMAIN) {
		throw new McpToolLockError(
			'MCP_TOOL_LOCK_INVALID',
			`MCP tool lockfile must declare version ${MCP_TOOL_LOCK_VERSION} and domain "${MCP_TOOL_LOCK_DOMAIN}".`,
		);
	}
	if (!record.tools || typeof record.tools !== 'object' || Array.isArray(record.tools)) {
		throw new McpToolLockError('MCP_TOOL_LOCK_INVALID', 'MCP tool lockfile is missing tools map.');
	}
	const tools: Record<string, McpToolLockEntry> = {};
	for (const [name, entry] of Object.entries(record.tools)) {
		if (
			!entry
			|| typeof entry !== 'object'
			|| typeof (entry as McpToolLockEntry).definitionSha256 !== 'string'
			|| !/^[0-9a-f]{64}$/i.test((entry as McpToolLockEntry).definitionSha256)
		) {
			throw new McpToolLockError(
				'MCP_TOOL_LOCK_INVALID',
				`MCP tool lockfile entry for "${name}" must contain a 64-hex definitionSha256.`,
			);
		}
		tools[name] = { definitionSha256: (entry as McpToolLockEntry).definitionSha256 };
	}
	return { version: 2, domain: MCP_TOOL_LOCK_DOMAIN, tools };
}

export type McpToolLockVerification =
	| { ok: true; hash: string }
	| {
			ok: false;
			code: McpToolLockErrorCode;
			hash: string;
			expected: string | null;
			message: string;
	  };

export function verifyMcpToolAgainstLock(
	tool: unknown,
	manifest: McpToolLockManifest,
): McpToolLockVerification {
	const name = extractToolName(tool);
	if (!name) {
		return {
			ok: false,
			code: 'MCP_TOOL_LOCK_INVALID',
			hash: '',
			expected: null,
			message: 'Advertised MCP tool is missing a non-empty name.',
		};
	}
	const hash = computeMcpToolDefinitionHash(tool);
	const expected = manifest.tools[name]?.definitionSha256 ?? null;
	if (!expected) {
		return {
			ok: false,
			code: 'UNAPPROVED_MCP_TOOL',
			hash,
			expected: null,
			message: `MCP tool "${name}" is not pinned in the tool lockfile; refusing to expose it.`,
		};
	}
	if (expected.toLowerCase() !== hash) {
		return {
			ok: false,
			code: 'MCP_SCHEMA_HASH_MISMATCH',
			hash,
			expected,
			message: `MCP tool "${name}" advertised definition drifted from the pinned lockfile (expected ${expected}, got ${hash}).`,
		};
	}
	return { ok: true, hash };
}

export function verifyMcpToolCatalogAgainstLock(
	tools: readonly unknown[],
	manifest: McpToolLockManifest,
): { ok: true } | { ok: false; code: McpToolLockErrorCode; message: string } {
	if (!Array.isArray(tools)) {
		return {
			ok: false,
			code: 'MCP_TOOL_LOCK_INVALID',
			message: 'Advertised MCP tool catalog is not an array.',
		};
	}
	const seen = new Set<string>();
	for (const tool of tools) {
		const name = extractToolName(tool);
		if (!name) {
			return {
				ok: false,
				code: 'MCP_TOOL_LOCK_INVALID',
				message: 'Advertised MCP tool is missing a non-empty name.',
			};
		}
		if (seen.has(name)) {
			return {
				ok: false,
				code: 'MCP_TOOL_LOCK_INVALID',
				message: `Advertised MCP catalog contains duplicate tool "${name}".`,
			};
		}
		seen.add(name);
		const verified = verifyMcpToolAgainstLock(tool, manifest);
		if (!verified.ok) {
			return { ok: false, code: verified.code, message: verified.message };
		}
	}
	const missing = Object.keys(manifest.tools).filter((name) => !seen.has(name));
	if (missing.length > 0) {
		return {
			ok: false,
			code: 'MCP_TOOL_LOCK_INVALID',
			message: `Pinned MCP tool(s) missing from advertised catalog: ${missing.toSorted().join(', ')}.`,
		};
	}
	return { ok: true };
}
