import {
	createCipheriv,
	createDecipheriv,
	createHash,
	randomBytes,
	scryptSync,
	timingSafeEqual,
} from 'node:crypto';
import { z } from 'zod';
import { BundleValidationError } from './errors';
import type { MemoryEntry } from './types';

// --- Secret Filter & DLP Guard ---

export interface DlpMatch {
	rule: string;
	count: number;
}

export interface DlpRedactionResult {
	redacted: string;
	matches: DlpMatch[];
	totalRedacted: number;
}

interface DlpRule {
	id: string;
	pattern: RegExp;
	replace: (...args: unknown[]) => string;
}

const DLP_RULES: DlpRule[] = [
	{
		id: 'PRIVATE_KEY_BLOCK',
		pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
		replace: () => '[REDACTED:PRIVATE_KEY]',
	},
	{
		id: 'OPENAI_OR_ANTHROPIC_KEY',
		pattern: /\b(sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,})\b/g,
		replace: () => '[REDACTED:API_KEY]',
	},
	{
		id: 'GOOGLE_API_KEY',
		pattern: /\bAIza[0-9A-Za-z\-_]{24,}\b/g,
		replace: () => '[REDACTED:GOOGLE_KEY]',
	},
	{
		id: 'GITHUB_TOKEN',
		pattern: /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
		replace: () => '[REDACTED:GITHUB_TOKEN]',
	},
	{
		id: 'AWS_ACCESS_KEY',
		pattern: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g,
		replace: () => '[REDACTED:AWS_KEY]',
	},
	{
		id: 'JWT_TOKEN',
		pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
		replace: () => '[REDACTED:JWT]',
	},
	{
		id: 'BEARER_SECRET',
		pattern: /(Authorization:\s*Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi,
		replace: (_match, prefix) => `${String(prefix ?? '')}[REDACTED:BEARER]`,
	},
	{
		id: 'ENV_SECRET_ASSIGNMENT',
		pattern:
			/\b([A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY)[A-Z0-9_]*\s*=\s*["']?)([^\s"'\n]{8,})(["']?)/g,
		replace: (match, prefix, secret, suffix) => {
			if (String(secret ?? '').startsWith('[REDACTED:')) {
				return String(match ?? '');
			}
			return `${String(prefix ?? '')}[REDACTED:ENV_SECRET]${String(suffix ?? '')}`;
		},
	},
];

// Shortest possible match across DLP_RULES is 14 chars (e.g. `TOKEN=12345678`).
const DLP_MIN_MATCH_LEN = 14;
// Pure literal-anchor prefilter co-located with DLP_RULES: every rule above requires
// at least one of these substrings, guaranteeing 0% false negatives on the fast path.
const DLP_FAST_PREFILTER =
	/-----BEGIN |sk-|AIza|gh[pousr]_|github_pat_|A(?:KI|SI)A|eyJ|[Aa][Uu][Tt][Hh][Oo][Rr][Ii][Zz][Aa][Tt][Ii][Oo][Nn]:|API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY/;

export function redactSecrets(input: string): DlpRedactionResult {
	if (!input || input.length < DLP_MIN_MATCH_LEN || !DLP_FAST_PREFILTER.test(input)) {
		return { redacted: input, matches: [], totalRedacted: 0 };
	}
	let output = input;
	const matches: DlpMatch[] = [];
	let totalRedacted = 0;

	for (const rule of DLP_RULES) {
		let count = 0;
		output = output.replace(rule.pattern, (...args) => {
			const replacement = rule.replace(...args);
			if (replacement !== args[0]) {
				count += 1;
			}
			return replacement;
		});
		if (count > 0) {
			matches.push({ rule: rule.id, count });
			totalRedacted += count;
		}
	}

	return { redacted: output, matches, totalRedacted };
}

export function redactUnknownObject(value: Record<string, unknown>): {
	redacted: Record<string, unknown>;
	totalRedacted: number;
	rules: string[];
} {
	let totalRedacted = 0;
	let rulesSet: Set<string> | null = null;

	const walk = (node: unknown): unknown => {
		if (typeof node === 'string') {
			if (node.length < DLP_MIN_MATCH_LEN || !DLP_FAST_PREFILTER.test(node)) {
				return node;
			}
			const res = redactSecrets(node);
			if (res.totalRedacted > 0) {
				totalRedacted += res.totalRedacted;
				rulesSet ??= new Set<string>();
				for (const m of res.matches) rulesSet.add(m.rule);
			}
			return res.redacted;
		}
		if (Array.isArray(node)) {
			const out: unknown[] = [];
			for (let i = 0; i < node.length; i++) {
				out.push(walk(node[i]));
			}
			return out;
		}
		if (node && typeof node === 'object') {
			const src = node as Record<string, unknown>;
			const out: Record<string, unknown> = {};
			for (const k in src) {
				if (Object.hasOwn(src, k)) {
					out[k] = walk(src[k]);
				}
			}
			return out;
		}
		return node;
	};

	return {
		redacted: walk(value) as Record<string, unknown>,
		totalRedacted,
		rules: rulesSet ? [...rulesSet] : [],
	};
}

const ESC_CHAR = String.fromCharCode(27);
const BEL_CHAR = String.fromCharCode(7);
const ANSI_ESCAPE_RE = new RegExp(
	`${ESC_CHAR}(?:\\[[0-9;?]*[ -/]*[@-~]|\\][^${BEL_CHAR}]*(?:${BEL_CHAR}|${ESC_CHAR}\\\\))`,
	'g',
);
// C0/C1 controls except tab and newline (CR is normalized away first). Built
// from char codes so the source carries no literal control characters.
const CONTROL_CHARS_RE = new RegExp(
	`[${String.fromCharCode(0)}-${String.fromCharCode(8)}${String.fromCharCode(11)}-${String.fromCharCode(12)}${String.fromCharCode(14)}-${String.fromCharCode(31)}${String.fromCharCode(127)}-${String.fromCharCode(159)}]`,
	'g',
);
// URLs carrying a key identifier (e.g. /workspaces/<ws>/keys/<id>) — the id is not a
// secret itself but must never land verbatim in the event log / breaker rows.
const KEY_ID_URL_RE = /(https?:\/\/[^\s"'()<>]*\/keys\/)[A-Za-z0-9_-]{8,}/gi;
const LONG_HEX_ID_RE = /\b[0-9a-f]{48,}\b/gi;

export interface SanitizedEventText {
	text: string;
	/** Count of identifier redactions (excludes ANSI/control stripping and truncation). */
	redactedCount: number;
}

/**
 * Central sanitizer for everything persisted into the event log, breaker rows, and
 * telemetry: strips ANSI escapes/control chars, redacts key-id URLs and long hex
 * identifiers, collapses blank-line runs, then caps length with an explicit marker
 * instead of silently head-slicing at each call site.
 */
export function sanitizeEventText(input: string, maxLen = 1000): SanitizedEventText {
	let text = String(input ?? '').replace(/\r\n?/g, '\n');
	text = text.replace(ANSI_ESCAPE_RE, '');
	text = text.replace(CONTROL_CHARS_RE, '');
	let redactedCount = 0;
	text = text.replace(KEY_ID_URL_RE, (_m, prefix: string) => {
		redactedCount += 1;
		return `${prefix}[REDACTED:KEY_ID]`;
	});
	text = text.replace(LONG_HEX_ID_RE, () => {
		redactedCount += 1;
		return '[REDACTED:ID]';
	});
	text = text.replace(/\n{3,}/g, '\n\n');
	if (text.length > maxLen) {
		// The marker is part of the cap, not extra: callers pass maxLen as a hard
		// bound (breaker rows, telemetry), and an over-cap result would truncate
		// again on re-sanitize, breaking idempotence.
		const marker = `…[truncated ${text.length - maxLen} chars]`;
		text =
			maxLen > marker.length
				? `${text.slice(0, maxLen - marker.length)}${marker}`
				: text.slice(0, maxLen);
	}
	return { text, redactedCount };
}

// --- SHA-256 Hash-Chain Tamper Evidence for Unified Audit Log ---

export const GENESIS_HASH = '0'.repeat(64);

export interface HashableEventFields {
	timestamp: string;
	traceId: string;
	taskId: string | null;
	contextId: string | null;
	harness: string;
	agentId: string | null;
	eventType: string;
	severity: string;
	message: string;
	metadataJson: string;
}

export function computeEventHash(prevHash: string, fields: HashableEventFields): string {
	const payload = [
		prevHash || GENESIS_HASH,
		fields.timestamp,
		fields.traceId,
		fields.taskId ?? '',
		fields.contextId ?? '',
		fields.harness,
		fields.agentId ?? '',
		fields.eventType,
		fields.severity,
		fields.message,
		fields.metadataJson,
	].join('|');
	return createHash('sha256').update(payload, 'utf8').digest('hex');
}

export interface ChainVerificationReport {
	valid: boolean;
	checkedCount: number;
	brokenIds: number[];
	headHash: string;
	verifiedAt: string;
}

export function verifyHashChainRecords(
	rowsAsc: Array<HashableEventFields & { id: number; prevHash: string; eventHash: string }>,
): ChainVerificationReport {
	let expectedPrev = GENESIS_HASH;
	const brokenIds: number[] = [];
	let headHash = GENESIS_HASH;

	for (const row of rowsAsc) {
		const computed = computeEventHash(expectedPrev, row);
		if (row.prevHash !== expectedPrev || row.eventHash !== computed) {
			brokenIds.push(row.id);
		}
		expectedPrev = row.eventHash || computed;
		headHash = expectedPrev;
	}

	return {
		valid: brokenIds.length === 0,
		checkedCount: rowsAsc.length,
		brokenIds,
		headHash,
		verifiedAt: new Date().toISOString(),
	};
}

// --- Encrypted Memory Bundle (.ahub) with AES-256-GCM + scrypt ---

export interface EncryptedMemoryBundle {
	format: 'agent-hub-memory-bundle';
	version: 1;
	algorithm: 'aes-256-gcm';
	kdf: 'scrypt';
	createdAt: string;
	entryCount: number;
	salt: string;
	iv: string;
	authTag: string;
	plaintextSha256: string;
	ciphertext: string;
}

export function encryptMemoryBundle(
	entries: MemoryEntry[],
	passphrase: string,
): EncryptedMemoryBundle {
	if (!passphrase || passphrase.length < 6) {
		throw new BundleValidationError(
			'Encryption passphrase for .ahub bundle must be at least 6 characters.',
		);
	}
	const plaintext = JSON.stringify({
		exportedAt: new Date().toISOString(),
		entries,
	});
	const plaintextSha256 = createHash('sha256').update(plaintext, 'utf8').digest('hex');
	const salt = randomBytes(16);
	const iv = randomBytes(12);
	const key = scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 });
	const cipher = createCipheriv('aes-256-gcm', key, iv);
	const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
	const authTag = cipher.getAuthTag();

	return {
		format: 'agent-hub-memory-bundle',
		version: 1,
		algorithm: 'aes-256-gcm',
		kdf: 'scrypt',
		createdAt: new Date().toISOString(),
		entryCount: entries.length,
		salt: salt.toString('base64'),
		iv: iv.toString('base64'),
		authTag: authTag.toString('base64'),
		plaintextSha256,
		ciphertext: encrypted.toString('base64'),
	};
}

const EncryptedMemoryBundleSchema = z.object({
	format: z.literal('agent-hub-memory-bundle'),
	version: z.literal(1),
	algorithm: z.literal('aes-256-gcm'),
	kdf: z.literal('scrypt'),
	createdAt: z.string(),
	entryCount: z.number().int().nonnegative(),
	salt: z.string().min(1),
	iv: z.string().min(1),
	authTag: z.string().min(1),
	plaintextSha256: z.string().length(64),
	ciphertext: z.string(),
});

export function decryptMemoryBundle(
	bundle: EncryptedMemoryBundle,
	passphrase: string,
): { entries: MemoryEntry[]; exportedAt: string; verifiedSha256: boolean } {
	const parsedBundle = EncryptedMemoryBundleSchema.safeParse(bundle);
	if (!parsedBundle.success) {
		throw new BundleValidationError('Bundle has invalid format (.ahub).');
	}
	if (!passphrase || passphrase.length < 6) {
		throw new BundleValidationError('Enter a valid decryption passphrase (min. 6 characters).');
	}

	try {
		const salt = Buffer.from(bundle.salt, 'base64');
		const iv = Buffer.from(bundle.iv, 'base64');
		const authTag = Buffer.from(bundle.authTag, 'base64');
		const ciphertext = Buffer.from(bundle.ciphertext, 'base64');
		const key = scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 });

		const decipher = createDecipheriv('aes-256-gcm', key, iv);
		decipher.setAuthTag(authTag);
		const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
			'utf8',
		);

		const actualSha = createHash('sha256').update(decrypted, 'utf8').digest('hex');
		const actualBuf = Buffer.from(actualSha, 'utf8');
		const expectedBuf = Buffer.from(bundle.plaintextSha256, 'utf8');
		if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
			throw new BundleValidationError(
				'SHA-256 integrity check failed — bundle contents are corrupted.',
			);
		}

		const parsed = JSON.parse(decrypted) as { exportedAt: string; entries: MemoryEntry[] };
		if (!Array.isArray(parsed.entries)) {
			throw new BundleValidationError('Decrypted bundle does not contain a memory entries array.');
		}
		return {
			entries: parsed.entries,
			exportedAt: parsed.exportedAt || bundle.createdAt,
			verifiedSha256: true,
		};
	} catch (err) {
		if (err instanceof BundleValidationError) {
			throw err;
		}
		throw new Error('Bundle decryption failed (incorrect passphrase or corrupted data).', {
			cause: err,
		});
	}
}

// --- Loopback URL Validator for Local LLM (SSRF Protection) ---

export function assertSafeLocalLlmUrl(rawUrl: string): URL {
	const parsed = new URL(rawUrl);
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		throw new Error(`Disallowed protocol for local LLM: ${parsed.protocol}`);
	}
	const host = parsed.hostname.toLowerCase();
	const allowedHosts = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
	if (!allowedHosts.has(host)) {
		throw new Error(
			`Local LLM layer only allows loopback addresses (localhost / 127.0.0.1), got: ${host}`,
		);
	}
	return parsed;
}
