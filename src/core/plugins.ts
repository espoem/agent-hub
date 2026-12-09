import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { HarnessIdSchema, toErrorMessage } from './errors';
import { confinePath } from './sandbox';
import type {
	ExecutionHooks,
	ExecutionRequest,
	ExecutionResult,
	HarnessId,
	HarnessPluginManifest,
	HubConfig,
	PluginRegistrySnapshot,
	StrategyType,
} from './types';

/**
 * Typed Plugin SDK interfaces for custom harness adapters and community orchestration strategies.
 */
export interface HarnessPlugin {
	id: string;
	name: string;
	version: string;
	harness: HarnessId;
	description: string;
	capabilities: string[];
	execute(req: ExecutionRequest, cfg: HubConfig, hooks?: ExecutionHooks): Promise<ExecutionResult>;
}

export interface StrategyPlugin {
	id: string;
	name: string;
	version: string;
	strategy: StrategyType | string;
	description: string;
	rankCandidates?(candidates: string[], req: ExecutionRequest): string[];
}

export const PluginManifestSchema = z.object({
	id: z
		.string()
		.trim()
		.min(2)
		.max(64)
		.regex(
			/^[a-z0-9][a-z0-9-_]*$/,
			'Plugin ID may only contain lowercase letters, digits, hyphens, and underscores.',
		),
	name: z.string().trim().min(2).max(120),
	version: z
		.string()
		.trim()
		.regex(/^\d+\.\d+\.\d+/, 'Version must follow SemVer format (e.g. 1.0.0).'),
	kind: z.enum(['harness', 'strategy']),
	description: z.string().trim().min(4).max(320),
	harness: HarnessIdSchema.optional(),
	roleDefaults: z
		.object({
			strategy: z.enum(['fallback', 'race', 'council']).optional(),
			isolate: z.boolean().optional(),
			requireApproval: z.boolean().optional(),
		})
		.optional(),
	capabilities: z.array(z.string().trim().min(1).max(48)).max(16).default([]),
	enabled: z.boolean().default(true),
});

let cachedPluginsSnapshot: {
	key: string;
	mtimeMs: number;
	snapshot: PluginRegistrySnapshot;
} | null = null;

export function invalidatePluginDiscoveryCache(): void {
	cachedPluginsSnapshot = null;
}

/**
 * Pure stateless plugin manifest loader confined strictly to `<repoRoot>/plugins/`.
 * Never executes untrusted code during discovery and prevents path traversal.
 */
export function discoverPlugins(
	pluginsDirRel = 'plugins',
	repoRoot: string = process.cwd(),
): PluginRegistrySnapshot {
	const safePluginsDir = confinePath(join(repoRoot, pluginsDirRel), repoRoot);
	const loadedAt = new Date().toISOString();
	const plugins: HarnessPluginManifest[] = [];
	const errors: Array<{ file: string; message: string }> = [];

	if (!existsSync(safePluginsDir)) {
		return { pluginsDir: safePluginsDir, loadedAt, plugins, errors };
	}

	const dirMtimeMs = statSync(safePluginsDir).mtimeMs;
	const cacheKey = `${safePluginsDir}|${pluginsDirRel}`;
	if (
		cachedPluginsSnapshot
		&& cachedPluginsSnapshot.key === cacheKey
		&& cachedPluginsSnapshot.mtimeMs === dirMtimeMs
	) {
		return cachedPluginsSnapshot.snapshot;
	}

	const entries = readdirSync(safePluginsDir, { withFileTypes: true });
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.endsWith('.plugin.json')) continue;
		const absFile = confinePath(resolve(safePluginsDir, entry.name), safePluginsDir);
		try {
			const raw = JSON.parse(readFileSync(absFile, 'utf8')) as unknown;
			const parsed = PluginManifestSchema.safeParse(raw);
			if (!parsed.success) {
				errors.push({
					file: entry.name,
					message: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
				});
				continue;
			}
			plugins.push({
				...parsed.data,
				sourceFile: `${pluginsDirRel}/${entry.name}`,
			});
		} catch (err) {
			errors.push({
				file: entry.name,
				message: toErrorMessage(err),
			});
		}
	}

	const sortedPlugins = plugins.toSorted((a, b) => a.id.localeCompare(b.id));
	const snapshot: PluginRegistrySnapshot = {
		pluginsDir: safePluginsDir,
		loadedAt,
		plugins: sortedPlugins,
		errors,
	};
	cachedPluginsSnapshot = { key: cacheKey, mtimeMs: dirMtimeMs, snapshot };
	return snapshot;
}
