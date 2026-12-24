import { closeSync, fstatSync, openSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { debuglog } from 'node:util';
import { resolveHubPaths } from './daemon';
import { type QuotaBandThresholds, resolveQuotaBandThresholds } from './finops';
import { hubRoleProfilesFromCatalog, verifyHubConfigAlignment } from './orchestrationConfig';
import { checkPlaces } from './vmAgent';
import type { HubConfig } from './types';

const QUOTA_BAND_KEYS = new Set(['yellow', 'orange', 'red', 'hysteresis']);

export function getDefaultConfigPath(): string {
	return resolveHubPaths().configPath;
}

export interface RuntimeContext {
	depth: number;
	selfAgent: string;
	debug: boolean;
}

export function getRuntimeContext(): RuntimeContext {
	return {
		depth: Number(process.env.AGENT_HUB_DEPTH ?? '0') || 0,
		selfAgent: process.env.AGENT_HUB_SELF || '',
		debug: process.env.AGENT_HUB_DEBUG === '1',
	};
}

// Built-in Node.js stderr debug logger (NODE_DEBUG=agent-hub); never touches stdout (MCP/ACP stdio safe)
export const debugLog = debuglog('agent-hub');

let cachedHubConfig: {
	path: string;
	mtimeMs: number;
	size: number;
	config: HubConfig;
} | null = null;

export function getConfigVersionStamp(configPath: string = getDefaultConfigPath()): string {
	try {
		const st = statSync(configPath);
		return `${st.mtimeMs}:${st.size}`;
	} catch {
		return 'missing';
	}
}

export function loadConfig(configPath: string = getDefaultConfigPath()): HubConfig {
	// One open file for the stamp and the text, so a file replaced in between cannot mix the two.
	const file = openSync(configPath, 'r');
	try {
		return readConfig(configPath, file);
	} finally {
		closeSync(file);
	}
}

function readConfig(configPath: string, file: number): HubConfig {
	const st = fstatSync(file);
	if (
		cachedHubConfig
		&& cachedHubConfig.path === configPath
		&& cachedHubConfig.mtimeMs === st.mtimeMs
		&& cachedHubConfig.size === st.size
	) {
		return cachedHubConfig.config;
	}
	const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		throw new Error(`Invalid agent configuration in "${configPath}": expected a JSON object.`);
	}
	const rawObj = raw as Record<string, unknown>;
	if ('roles' in rawObj || 'agents' in rawObj) {
		throw new Error(
			`Invalid agent configuration in "${configPath}": legacy keys "roles"/"agents" are no longer supported; use "backends" with catalog-backed role profiles.`,
		);
	}
	if (
		rawObj.roleProfiles !== undefined
		&& (typeof rawObj.roleProfiles !== 'object'
			|| rawObj.roleProfiles === null
			|| Array.isArray(rawObj.roleProfiles))
	) {
		throw new Error(
			`Invalid agent configuration in "${configPath}": invalid "roleProfiles" object.`,
		);
	}
	if (!rawObj.backends || typeof rawObj.backends !== 'object' || Array.isArray(rawObj.backends)) {
		throw new Error(
			`Invalid agent configuration in "${configPath}": missing or invalid "backends" object.`,
		);
	}
	const parsed = rawObj as Partial<HubConfig>;
	// ADR-0007: the typed catalog in orchestrationConfig.ts is the source of
	// truth for role profiles; config/agents.json carries operator overrides
	// (backend binaries, quotas, allowed roots) and may override
	// individual profile fields, validated fail-closed below.
	const roleProfiles: HubConfig['roleProfiles'] = hubRoleProfilesFromCatalog();
	for (const [profileId, override] of Object.entries(parsed.roleProfiles ?? {})) {
		roleProfiles[profileId] = Object.assign({}, roleProfiles[profileId], override);
	}
	const backends = parsed.backends as HubConfig['backends'];
	const config: HubConfig = {
		defaults: {
			timeoutMs: 180_000,
			failureThreshold: 2,
			baseCooldownMs: 60_000,
			maxCooldownMs: 900_000,
			maxDepth: 5,
			defaultRole: Object.keys(roleProfiles)[0] ?? 'scout',
			maxHistoryMessages: 24,
			autoHandoffOnFallback: true,
			preHandoffThreshold: 0.85,
			dlpEnabled: true,
			scoutCacheTtlSec: 1800,
			...parsed.defaults,
		},
		roleProfiles,
		backends,
	};
	checkPlaces(config);
	// Fail closed on unordered quota band thresholds instead of reporting misleading bands.
	const bandOverrides: unknown = parsed.defaults?.quotaBands ?? {};
	if (
		!bandOverrides
		|| typeof bandOverrides !== 'object'
		|| Array.isArray(bandOverrides)
		|| Object.keys(bandOverrides).some((k) => !QUOTA_BAND_KEYS.has(k))
	) {
		throw new Error(
			'quotaBands: expected an object with only the keys yellow, orange, red and hysteresis',
		);
	}
	config.defaults.quotaBands = resolveQuotaBandThresholds(
		bandOverrides as Partial<QuotaBandThresholds>,
		config.defaults.preHandoffThreshold,
	);
	// Fail-closed drift check applies to the shipped repo config. Env-redirected
	// or fixture configs (simulator-only test harnesses) legitimately omit most
	// catalog backends; dispatch already skips candidates whose backend is absent.
	if (resolve(configPath) === resolve(process.cwd(), 'config', 'agents.json')) {
		const alignmentIssues = verifyHubConfigAlignment(config);
		if (alignmentIssues.length > 0) {
			throw new Error(
				`Hub configuration drift against the TypeScript catalog in "${configPath}": ${alignmentIssues
					.map((issue) => `${issue.path} ${issue.message}`)
					.join('; ')}`,
			);
		}
	}
	cachedHubConfig = { path: configPath, mtimeMs: st.mtimeMs, size: st.size, config };
	return config;
}
