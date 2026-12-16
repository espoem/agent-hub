import {
	createHash,
	generateKeyPairSync,
	randomBytes,
	sign,
	verify,
	type KeyObject,
} from 'node:crypto';
import type { ExecutionRoute } from './types';

export const CAPABILITY_TOKEN_DOMAIN = 'hub-cap:v1:';

export interface CapabilityTokenClaims {
	v: 1;
	jti: string;
	sub: string;
	rootTaskId: string;
	taskId: string;
	parentRunId: string | null;
	depth: number;
	roleType: string;
	route: ExecutionRoute;
	allowedTools: string[];
	issuedAt: number;
	expiresAt: number;
}

export interface CapabilityKeyPair {
	privateKey: KeyObject;
	publicKey: KeyObject;
}

export function generateCapabilityKeyPair(): CapabilityKeyPair {
	const { privateKey, publicKey } = generateKeyPairSync('ed25519');
	return { privateKey, publicKey };
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === 'string' && value.trim().length > 0;
}

function signablePayload(payloadBase64Url: string): Buffer {
	return Buffer.from(`${CAPABILITY_TOKEN_DOMAIN}${payloadBase64Url}`, 'utf8');
}

/**
 * Signs a scoped capability token with Ed25519 over the domain-separated payload
 * (`hub-cap:v1:<base64url-json>.<base64url-signature>`). No external JWT library
 * is used; the domain prefix is bound into the signed bytes to prevent cross-use.
 */
export function signCapabilityToken(claims: CapabilityTokenClaims, privateKey: KeyObject): string {
	const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
	const signature = sign(null, signablePayload(payload), privateKey).toString('base64url');
	return `${CAPABILITY_TOKEN_DOMAIN}${payload}.${signature}`;
}

export function verifyCapabilityToken(
	token: string,
	publicKey: KeyObject,
	nowMs = Date.now(),
): CapabilityTokenClaims | null {
	if (typeof token !== 'string' || !token.startsWith(CAPABILITY_TOKEN_DOMAIN)) return null;
	const rest = token.slice(CAPABILITY_TOKEN_DOMAIN.length);
	const dot = rest.indexOf('.');
	if (dot <= 0 || dot !== rest.lastIndexOf('.') || dot === rest.length - 1) return null;
	const payload = rest.slice(0, dot);
	const signature = rest.slice(dot + 1);

	let valid = false;
	try {
		valid = verify(null, signablePayload(payload), publicKey, Buffer.from(signature, 'base64url'));
	} catch {
		return null;
	}
	if (!valid) return null;

	let parsed: unknown;
	try {
		parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
	} catch {
		return null;
	}
	const claims = parsed as Partial<CapabilityTokenClaims> | null;
	if (
		!claims
		|| claims.v !== 1
		|| !isNonEmptyString(claims.jti)
		|| !isNonEmptyString(claims.sub)
		|| !isNonEmptyString(claims.rootTaskId)
		|| !isNonEmptyString(claims.taskId)
		|| (claims.parentRunId !== null && !isNonEmptyString(claims.parentRunId))
		|| typeof claims.depth !== 'number'
		|| !Number.isInteger(claims.depth)
		|| claims.depth < 0
		|| !isNonEmptyString(claims.roleType)
		|| (claims.route !== 'inline' && claims.route !== 'ephemeral' && claims.route !== 'durable')
		|| !Array.isArray(claims.allowedTools)
		|| claims.allowedTools.length === 0
		|| !claims.allowedTools.every((tool) => isNonEmptyString(tool))
		|| typeof claims.issuedAt !== 'number'
		|| typeof claims.expiresAt !== 'number'
		|| !Number.isFinite(claims.issuedAt)
		|| !Number.isFinite(claims.expiresAt)
		|| claims.expiresAt <= claims.issuedAt
		|| nowMs < claims.issuedAt
		|| nowMs >= claims.expiresAt
	) {
		return null;
	}
	return claims as CapabilityTokenClaims;
}

export function hashCapabilityToken(rawToken: string): string {
	return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export function randomCapabilityId(): string {
	return randomBytes(16).toString('hex');
}
