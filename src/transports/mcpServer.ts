import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
	type CallToolResult,
	CallToolRequestSchema,
	ListToolsRequestSchema,
	SubscribeRequestSchema,
	UnsubscribeRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { RESOURCE_MIME_TYPE, RESOURCE_URI_META_KEY } from '@modelcontextprotocol/ext-apps/server';
import type { Request, Response } from 'express';
import { z } from 'zod';
import {
	buildDagRootEnvelope,
	buildWorkingEnvelope,
	HandoffCapsulePayloadSchema,
	HubStatusPayloadSchema,
	ReviewPatchMcpOutputSchema,
	RootTaskEnvelopeMcpOutputSchema,
	TaskInspectResultSchema,
	TaskListResultSchema,
} from '../core/contextFirewall';
import { runBestOfN } from '../core/bestOfN';
import { DagNodeSpecSchema, executeDagPlan } from '../core/dag';
import { resolveHubPaths } from '../core/daemon';
import { HarnessIdSchema, toErrorMessage } from '../core/errors';
import {
	loadMcpToolLock,
	McpToolLockError,
	type McpToolLockManifest,
	verifyMcpToolAgainstLock,
	verifyMcpToolCatalogAgainstLock,
} from '../core/mcpToolLock';
import { assertCanNest, defaultLeaseRegistry, type VerifiedLease } from '../core/nestingLease';
import { ContextModeSchema, ExecutionRouteSchema } from '../core/orchestrationConfig';
import { parseUnifiedDiffHunks } from '../core/patchReview';
import { evaluateRoutingPolicy } from '../core/policies';
import { runTaskWithIsolation } from '../core/runner';
import { allowedWorkingRoots, confinePath, probeSandboxBackends } from '../core/sandbox';
import { importJournal } from '../core/execution/journal';
import { listRuns } from '../core/execution/overview';
import { traceJson } from '../core/execution/trace';
import { guardLedgerSummary } from '../core/guardLedger';
import { getRuntimeContext, loadConfig, store } from '../core/store';
import {
	applyProjectInstructionsSync,
	buildProjectInstructionsPlan,
	PROMPT_TEMPLATES,
	runActiveHealthProbes,
} from '../core/sync';
import {
	coordinateTask,
	dispatchAndPersistTask,
	reviewPendingTaskPatch,
} from '../core/taskService';
import type {
	CompactResultEnvelope,
	ExecutionHooks,
	HarnessId,
	HubConfig,
	RootTaskEnvelope,
} from '../core/types';

export const MCP_APP_RESOURCE_URI = 'ui://agent-hub/control-panel.html';
export const ANTIGRAVITY_UI_EXT_KEY = 'com.google.antigravity/ui';

export interface AntigravityUiEntrypoint {
	type: 'aux_pane' | 'global';
	title?: string;
}

export interface McpAppResourceCsp {
	connectDomains: string[];
	resourceDomains: string[];
}

export function extractBareOrigin(publicBaseUrl: string): string {
	try {
		return new URL(publicBaseUrl).origin;
	} catch {
		return 'http://localhost:3000';
	}
}

export function buildMcpAppResourceCsp(publicBaseUrl: string): McpAppResourceCsp {
	const origin = extractBareOrigin(publicBaseUrl);
	return {
		connectDomains: [origin],
		resourceDomains: [origin, 'https://fonts.googleapis.com', 'https://fonts.gstatic.com'],
	};
}

export function rewriteMcpAppHtmlAssetOrigins(html: string, publicBaseUrl: string): string {
	const origin = extractBareOrigin(publicBaseUrl);
	return html.replace(/(src|href)="\/assets\//g, `$1="${origin}/assets/`);
}

export function buildMcpAppToolMeta(options?: {
	antigravityEntrypoints?: AntigravityUiEntrypoint[];
	visibility?: Array<'model' | 'app'>;
}): Record<string, unknown> {
	const uiMeta: Record<string, unknown> = {
		resourceUri: MCP_APP_RESOURCE_URI,
	};
	if (options?.visibility?.length) {
		uiMeta.visibility = options.visibility;
	}
	const meta: Record<string, unknown> = {
		ui: uiMeta,
		[RESOURCE_URI_META_KEY]: MCP_APP_RESOURCE_URI,
	};
	if (options?.antigravityEntrypoints?.length) {
		meta[ANTIGRAVITY_UI_EXT_KEY] = {
			entrypoints: options.antigravityEntrypoints,
		};
	}
	return meta;
}

export const MCP_SUBSCRIBABLE_URIS = [
	'memory://agent-hub/entries',
	'events://agent-hub/recent',
	'breakers://agent-hub/status',
	'patches://agent-hub/pending',
] as const;

class McpSubscriptionRegistry {
	#sessions = new Map<string, Set<string>>();
	#totalNotificationsPushed = 0;

	registerSession(sessionId: string): Set<string> {
		const set = new Set<string>();
		this.#sessions.set(sessionId, set);
		return set;
	}

	unregisterSession(sessionId: string): void {
		const set = this.#sessions.get(sessionId);
		set?.clear();
		this.#sessions.delete(sessionId);
	}

	recordNotificationPushed(): void {
		this.#totalNotificationsPushed += 1;
	}

	getSnapshot() {
		const activeSubscriptions = [...this.#sessions.entries()].map(([sessionId, set]) => ({
			sessionId,
			uris: [...set],
		}));
		return {
			subscribableResources: MCP_SUBSCRIBABLE_URIS,
			activeSessions: this.#sessions.size,
			activeSubscriptions,
			totalNotificationsPushed: this.#totalNotificationsPushed,
		};
	}
}

const subscriptionRegistry = new McpSubscriptionRegistry();

export function getMcpSubscriptionSnapshot(): {
	subscribableResources: readonly string[];
	activeSessions: number;
	activeSubscriptions: Array<{ sessionId: string; uris: string[] }>;
	totalNotificationsPushed: number;
} {
	return subscriptionRegistry.getSnapshot();
}

export function mapEventTypeToResourceUris(eventType: string): string[] {
	const uris = new Set<string>(['events://agent-hub/recent']);
	if (eventType.startsWith('memory.') || eventType.startsWith('checkpoint.')) {
		uris.add('memory://agent-hub/entries');
	}
	if (
		eventType.startsWith('breaker.')
		|| eventType.startsWith('quota.')
		|| eventType.startsWith('agent.')
		|| eventType.startsWith('health.')
	) {
		uris.add('breakers://agent-hub/status');
	}
	if (
		eventType.startsWith('patch.')
		|| eventType.startsWith('sandbox.')
		|| eventType.startsWith('gate.')
	) {
		uris.add('patches://agent-hub/pending');
	}
	return [...uris];
}

function readMcpAppHtml(publicBaseUrl: string): string {
	const distHtml = resolve(process.cwd(), 'dist', 'mcp-app.html');
	if (existsSync(distHtml)) {
		return rewriteMcpAppHtmlAssetOrigins(readFileSync(distHtml, 'utf8'), publicBaseUrl);
	}
	// Dev / embedded fallback HTML pointing to the live SolidJS 2.x MCP App surface
	return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Agent Hub — MCP App</title>
  <style>
    body { margin: 0; font-family: "Plus Jakarta Sans", system-ui, sans-serif; background: #f8fafc; color: #0f172a; }
    .frame-wrap { width: 100%; height: 100vh; display: flex; flex-direction: column; }
    iframe { flex: 1; border: 0; width: 100%; }
  </style>
</head>
<body>
  <div class="frame-wrap">
    <iframe src="${publicBaseUrl}/mcp-app.html" title="Agent Hub MCP App"></iframe>
  </div>
</body>
</html>`;
}

function structuredToolResult<T extends Record<string, unknown>>(payload: T, isError = false) {
	return {
		...(isError ? { isError: true } : {}),
		structuredContent: payload,
		content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
	};
}

/**
 * Low-noise MCP tool result for `coordinate`: keeps full `structuredContent` while emitting
 * a single-line human summary in `content[0].text` instead of duplicating the full JSON payload.
 */
function compactEnvelopeToolResult(envelope: RootTaskEnvelope, isError = false) {
	const summaryOneLine = envelope.summary.replace(/\s+/g, ' ').slice(0, 180);
	const statusTag =
		envelope.kind === 'escalation' ? `${envelope.status}:${envelope.reason}` : envelope.status;
	const filesNote =
		envelope.changedFiles.length > 0 ? ` files=${envelope.changedFiles.length}` : '';
	return {
		...(isError ? { isError: true } : {}),
		structuredContent: envelope as unknown as Record<string, unknown>,
		content: [
			{
				type: 'text' as const,
				text: `[agent-hub] ${envelope.kind} (${statusTag}) task=${envelope.taskId}${filesNote}: ${summaryOneLine}`,
			},
		],
	};
}

/** Null when nothing in the configuration works in a VM: such work never waits in the queue. */
const replyAfter = ({ defaults }: HubConfig): number | null =>
	defaults.unattended?.replyAfterSeconds ?? null;

/**
 * Clients stop waiting for a tool after some minutes, and a run may wait for the user much longer. The call then
 * ends with what the run waits for, and the work goes on.
 */
export async function replyInTime(
	contextId: string,
	afterSeconds: number | null,
	work: (hooks: ExecutionHooks) => Promise<CallToolResult>,
	early: (envelope: CompactResultEnvelope) => CallToolResult = (envelope) =>
		structuredToolResult({ ...envelope }),
): Promise<CallToolResult> {
	if (afterSeconds === null) return work({});
	const { promise, resolve: reply } = Promise.withResolvers<CallToolResult>();
	let answered = false;
	let latest: Parameters<NonNullable<ExecutionHooks['onRun']>>[0] | null = null;
	let due = false;
	const look = () => {
		if (latest === null || !(due || latest.needsUser)) return;
		answered = true;
		reply(early(buildWorkingEnvelope(latest, contextId)));
	};
	const timer = setTimeout(() => {
		due = true;
		look();
	}, afterSeconds * 1000);
	const done = work({
		onRun(status) {
			latest = status;
			look();
		},
	});
	done
		.catch((err: unknown) => {
			if (answered) process.stderr.write(`[agent-hub] A task failed: ${toErrorMessage(err)}\n`);
		})
		.finally(() => clearTimeout(timer));
	return Promise.race([done, promise]);
}

export interface CreateMcpServerOptions {
	activeLease?: VerifiedLease | null;
	/** Lock manifest to enforce; defaults to the checked-in config/mcp-lock.json. Null is allowed only with collectToolDefinitions. */
	toolLock?: McpToolLockManifest | null;
	/** Generation-only collector: receives the exact SDK-advertised tool definitions from tools/list. */
	collectToolDefinitions?: (tools: unknown[]) => void;
}

function extractAdvertisedTools(result: unknown): unknown[] {
	const tools =
		result && typeof result === 'object' ? (result as { tools?: unknown }).tools : undefined;
	return Array.isArray(tools) ? tools : [];
}

export function createAgentHubMcpServer(
	publicBaseUrl = 'http://localhost:3000',
	options: CreateMcpServerOptions = {},
): McpServer {
	const toolLock = options.toolLock === undefined ? loadMcpToolLock() : options.toolLock;
	if (!toolLock && !options.collectToolDefinitions) {
		throw new McpToolLockError(
			'MCP_TOOL_LOCK_INVALID',
			'MCP tool lock verification cannot be disabled without a definition collector.',
		);
	}
	const sessionKey = `mcp-${randomUUID().slice(0, 8)}`;
	let subscribedUris: Set<string> | null = null;

	const server = new McpServer(
		{
			name: 'local-agent-hub',
			version: '2.1.0',
		},
		{
			capabilities: {
				resources: {
					subscribe: true,
					listChanged: true,
				},
			},
		},
	);

	// Enforce the pinned lock at the MCP protocol boundary (tools/list and tools/call)
	// instead of patching individual registration helpers. This covers server.tool(),
	// registerTool(), and RegisteredTool.update/enable/disable/remove drift.
	let rawListToolsHandler: ((request: unknown, extra: unknown) => unknown) | null = null;
	const lowLevelServer = server.server as unknown as {
		setRequestHandler: (schema: unknown, handler: (...args: unknown[]) => unknown) => void;
	};
	const originalSetRequestHandler = lowLevelServer.setRequestHandler.bind(lowLevelServer);
	const assertLockedCatalog = (tools: unknown[]) => {
		if (!toolLock) return;
		const verified = verifyMcpToolCatalogAgainstLock(tools, toolLock);
		if (!verified.ok) {
			throw new McpToolLockError(verified.code, verified.message);
		}
	};
	const readAdvertisedTools = (request: unknown, extra: unknown): unknown[] => {
		if (!rawListToolsHandler) {
			throw new McpToolLockError(
				'MCP_TOOL_LOCK_INVALID',
				'MCP server has no tools/list handler; refusing to expose unpinned tools.',
			);
		}
		const result = rawListToolsHandler(request, extra);
		if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
			throw new McpToolLockError(
				'MCP_TOOL_LOCK_INVALID',
				'Advertised MCP tools/list handler unexpectedly returned a promise.',
			);
		}
		return extractAdvertisedTools(result);
	};
	lowLevelServer.setRequestHandler = (
		schema: unknown,
		handler: (...args: unknown[]) => unknown,
	) => {
		if (schema === ListToolsRequestSchema) {
			rawListToolsHandler = handler;
			return originalSetRequestHandler(schema, (request: unknown, extra: unknown) => {
				const result = handler(request, extra);
				if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
					return (result as Promise<unknown>).then((resolved) => {
						assertLockedCatalog(extractAdvertisedTools(resolved));
						return resolved;
					});
				}
				assertLockedCatalog(extractAdvertisedTools(result));
				return result;
			});
		}
		if (schema === CallToolRequestSchema) {
			return originalSetRequestHandler(schema, async (request: unknown, extra: unknown) => {
				const toolName = (request as { params?: { name?: unknown } } | null)?.params?.name;
				const activeLease = options.activeLease ?? null;
				if (
					activeLease
					&& typeof toolName === 'string'
					&& !defaultLeaseRegistry.isToolAllowed(activeLease, toolName)
				) {
					throw new Error(`Tool "${toolName}" is not permitted for scoped Nesting Lease.`);
				}
				if (toolLock && typeof toolName === 'string' && rawListToolsHandler) {
					const advertised = readAdvertisedTools({ method: 'tools/list' }, extra).find(
						(tool) => (tool as { name?: unknown } | null)?.name === toolName,
					);
					if (advertised) {
						const verified = verifyMcpToolAgainstLock(advertised, toolLock);
						if (!verified.ok) {
							throw new McpToolLockError(verified.code, verified.message);
						}
					}
				}
				return handler(request, extra);
			});
		}
		return originalSetRequestHandler(schema, handler);
	};

	// Bidirectional MCP Resource Subscriptions (explicit subscribe/unsubscribe + cleanup)
	server.server.setRequestHandler(SubscribeRequestSchema, async (req) => {
		subscribedUris?.add(req.params.uri);
		return {};
	});

	server.server.setRequestHandler(UnsubscribeRequestSchema, async (req) => {
		subscribedUris?.delete(req.params.uri);
		return {};
	});

	// 1. Register MCP App Interactive Resource (ui://agent-hub/control-panel.html)
	// Includes SEP-1865 bare-origin CSP allowlist compatible with Antigravity, Claude Code & Copilot hosts.
	const mcpAppResourceMeta = {
		ui: {
			csp: buildMcpAppResourceCsp(publicBaseUrl),
		},
	};
	server.registerResource(
		'agent-hub-control-panel',
		MCP_APP_RESOURCE_URI,
		{
			title: 'Agent Hub Control Surface (SolidJS 2.x MCP App)',
			description:
				'Interactive MCP App control panel for agent coordination, diff approval, unified memory, and event logs (SEP-1865 + com.google.antigravity/ui).',
			mimeType: RESOURCE_MIME_TYPE,
			_meta: mcpAppResourceMeta,
		},
		async () => ({
			contents: [
				{
					uri: MCP_APP_RESOURCE_URI,
					mimeType: RESOURCE_MIME_TYPE,
					text: readMcpAppHtml(publicBaseUrl),
					_meta: mcpAppResourceMeta,
				},
			],
		}),
	);

	// 2. Register live Unified Memory & Event Log MCP Resources
	server.registerResource(
		'unified-memory-feed',
		'memory://agent-hub/entries',
		{
			title: 'Agent Hub Unified Memory',
			description:
				'Current shared memory across all harnesses (Claude Code, Antigravity, OpenCode, Pi, Copilot).',
			mimeType: 'application/json',
		},
		async () => ({
			contents: [
				{
					uri: 'memory://agent-hub/entries',
					mimeType: 'application/json',
					text: JSON.stringify(store.queryMemories({ limit: 50 }), null, 2),
				},
			],
		}),
	);

	server.registerResource(
		'unified-event-log',
		'events://agent-hub/recent',
		{
			title: 'Unified Event Log',
			description: 'Latest 50 events from the shared SQLite WAL database.',
			mimeType: 'application/json',
		},
		async () => ({
			contents: [
				{
					uri: 'events://agent-hub/recent',
					mimeType: 'application/json',
					text: JSON.stringify(store.queryEvents({ limit: 50 }), null, 2),
				},
			],
		}),
	);

	server.registerResource(
		'live-circuit-breakers',
		'breakers://agent-hub/status',
		{
			title: 'Live Circuit Breakers & Quotas',
			description:
				'Current circuit breaker and quota status across agents (supports MCP subscribe).',
			mimeType: 'application/json',
		},
		async () => ({
			contents: [
				{
					uri: 'breakers://agent-hub/status',
					mimeType: 'application/json',
					text: JSON.stringify(store.listBreakers(), null, 2),
				},
			],
		}),
	);

	server.registerResource(
		'pending-patches-feed',
		'patches://agent-hub/pending',
		{
			title: 'Pending Patches for Approval',
			description: 'List of isolated diffs awaiting hunk-level review (supports MCP subscribe).',
			mimeType: 'application/json',
		},
		async () => ({
			contents: [
				{
					uri: 'patches://agent-hub/pending',
					mimeType: 'application/json',
					text: JSON.stringify(store.listTasksByStates(['input-required'], 30), null, 2),
				},
			],
		}),
	);

	// 3. Tool: open_control_panel (MCP App launcher — Antigravity side panel aux_pane + sidebar global)
	server.registerTool(
		'open_control_panel',
		{
			title: 'Open Agent Hub MCP App',
			description:
				'Opens an interactive SolidJS 2.x MCP App panel for tracking fallbacks, approving diffs, and managing unified memory (supports Antigravity aux_pane side panel and full global sidebar).',
			inputSchema: {
				tab: z.enum(['overview', 'agents', 'events', 'memory']).optional(),
			},
			_meta: buildMcpAppToolMeta({
				antigravityEntrypoints: [
					{ type: 'aux_pane', title: 'Agent Hub Panel' },
					{ type: 'global', title: 'Agent Hub' },
				],
			}),
		},
		async ({ tab }) => {
			const activeTab = tab ?? 'overview';
			store.appendEvent({
				harness: 'mcp',
				eventType: 'mcp.app_opened',
				severity: 'info',
				message: `MCP App control panel opened (tab: ${activeTab}).`,
			});
			return {
				content: [
					{
						type: 'text',
						text: `Agent Hub control panel opened (tab: ${activeTab}).`,
					},
				],
			};
		},
	);

	// 3a. Tool: coordinate (unified low-noise coordinator replacing manual multi-tool orchestration)
	server.registerTool(
		'coordinate',
		{
			title: 'Coordinate Work via Agent Hub',
			description:
				'Unified low-noise coordinator (main human session -> coordinator -> subagents/DAG/Best-of-N). Automatically picks role/mode, enforces Context Firewall, chains verifier/high-risk review internally, and returns one compact envelope.',
			inputSchema: {
				prompt: z.string().min(1).describe('Task objective or instructions.'),
				mode: z
					.enum(['auto', 'single', 'dag', 'best_of_n', 'review'])
					.optional()
					.describe('Execution mode (default: auto).'),
				role: z.string().optional().describe('Optional role profile override.'),
				context_id: z.string().optional().describe('Shared context/thread identifier.'),
				cwd: z.string().optional().describe('Target workspace directory.'),
				isolate: z
					.boolean()
					.optional()
					.describe(
						'Work in an isolated git worktree and sandbox. Writing roles always do; false is refused for them.',
					),
				require_approval: z.boolean().optional().describe('Require human patch approval.'),
				auto_verify: z
					.boolean()
					.optional()
					.describe('Automatically chain read-only verifier on write tasks (default: true).'),
				owns: z.array(z.string()).optional().describe('Declared disjoint file ownership globs.'),
				tier: z
					.enum(['cheap', 'standard', 'capable'])
					.optional()
					.describe(
						'Model tier override for single dispatch; domain floors may raise the role tier.',
					),
				domain: z
					.enum(['security', 'ui', 'data-migration', 'backend-api', 'research-docs', 'testing'])
					.optional()
					.describe(
						'Closed-set domain label; inferred fail-open by the classifier branch when absent.',
					),
				eval_cmd: z.string().optional().describe('Deterministic eval command for Best-of-N.'),
				n: z.number().int().min(2).max(20).optional().describe('Candidate count for Best-of-N.'),
			},
			outputSchema: RootTaskEnvelopeMcpOutputSchema,
		},
		async (args) => {
			const activeLease = options.activeLease ?? null;
			const cfg = loadConfig();
			if (activeLease) {
				const roleName = args.role ?? 'scout';
				const check = assertCanNest({
					depth: activeLease.depth,
					maxDepth: cfg.defaults.maxDepth ?? 5,
					roleType: roleName,
					route: 'ephemeral',
					readOnly: Boolean(cfg.roleProfiles[roleName]?.readOnly),
				});
				if (!check.allowed) {
					return {
						isError: true,
						content: [{ type: 'text' as const, text: `Nesting denied: ${check.reason}` }],
					};
				}
			}
			const contextId = args.context_id ?? `coord-${randomUUID().slice(0, 8)}`;
			return replyInTime(
				contextId,
				replyAfter(cfg),
				async (hooks) => {
					const res = await coordinateTask(
						{
							prompt: args.prompt,
							mode: args.mode ?? 'auto',
							role: args.role,
							contextId,
							cwd: args.cwd,
							sourceHarness: 'mcp',
							isolate: args.isolate,
							requireApproval: args.require_approval,
							autoVerify: args.auto_verify ?? true,
							owns: args.owns,
							tier: args.tier,
							domain: args.domain,
							evalCmd: args.eval_cmd,
							n: args.n,
							abortOnFailure: true,
						},
						cfg,
						store,
						hooks,
					);
					return compactEnvelopeToolResult(
						res.envelope,
						!res.ok && res.envelope.status === 'failed',
					);
				},
				compactEnvelopeToolResult,
			);
		},
	);

	// 3b. Tool: hub_app_state (App-only live snapshot for sandboxed MCP App iframes via tools/call)
	server.registerTool(
		'hub_app_state',
		{
			title: 'Load Agent Hub State for MCP App UI',
			description:
				'Returns a compact JSON snapshot of agents, pending patches with parsed hunks, memory, checkpoints, and events for the MCP App UI.',
			inputSchema: {},
			_meta: buildMcpAppToolMeta({ visibility: ['app'] }),
		},
		async () => {
			const cfgDoc = loadConfig();
			const pendingApprovals = store.listTasksByStates(['input-required'], 30);
			const hunksByTask: Record<string, ReturnType<typeof parseUnifiedDiffHunks>> = {};
			for (const task of pendingApprovals) {
				const diff = task.pending?.diff || task.diffText || '';
				hunksByTask[task.id] = diff ? parseUnifiedDiffHunks(diff) : [];
			}
			const activeBlindReviewTaskIds = store.listActiveBlindReviewTaskIds();
			const recentRunsCount = store.listWorkerRuns({ limit: 200 }).length;
			const dagRunsCount = store.listDagRuns(100).length;
			const snapshot = {
				backends: Object.keys(cfgDoc.backends).map((id) => ({
					id,
					breaker: store.checkBreaker(id),
				})),
				roleProfilesCount: Object.keys(cfgDoc.roleProfiles).length,
				pendingApprovals,
				memoriesCount: store.countMemories(),
				checkpointsCount: store.listCheckpoints(100).length,
				recentRunsCount,
				dagRunsCount,
				activeBlindReviewTaskIds,
				events: store.queryEvents({ limit: 10 }),
				hunksByTask,
			};
			return {
				content: [{ type: 'text', text: JSON.stringify(snapshot) }],
			};
		},
	);

	// 4. Tool: delegate_role
	server.registerTool(
		'delegate_role',
		{
			title: 'Delegate Task by Role',
			description:
				'Delegates a task by Role Profile (dispatcher, orchestrator, scout, researcher, planner, architect, implementer, verifier, reviewer, juror, challenger, integrator, advisor, designer, visual) with Coordinator Context isolation and returns a structured CompactResultEnvelope or EscalationPayload without raw diffs or logs.',
			inputSchema: {
				role: z
					.string()
					.describe(
						'Role profile ID (e.g., scout, architect, implementer, verifier, reviewer, juror, orchestrator)',
					),
				prompt: z.string().min(1).describe('Task prompt'),
				cwd: z.string().optional().describe('Project working directory'),
				session_id: z
					.string()
					.optional()
					.describe('Shared context ID for multi-turn and cross-harness handoff'),
				source_harness: z
					.string()
					.optional()
					.describe('Source harness (claude-code, antigravity, opencode, pi, copilot, amp, codex)'),
				route: ExecutionRouteSchema.optional().describe(
					'Execution route: inline | ephemeral | durable',
				),
				context_mode: ContextModeSchema.optional().describe(
					'Context firewall mode: minimal_handoff | decision_context | independent_review | blind_eval',
				),
				constraints: z
					.array(z.string())
					.optional()
					.describe('List of mandatory constraints for the worker'),
				target_files: z.array(z.string()).optional().describe('Expected target files'),
				deliverable: z.string().optional().describe('Expected structured deliverable'),
				decision_ids: z
					.array(z.string())
					.optional()
					.describe('Memory decision IDs passed in decision_context mode'),
				isolate: z
					.boolean()
					.optional()
					.describe(
						'Work in an isolated git worktree and sandbox. Writing roles always do; false is refused for them.',
					),
				require_approval: z
					.boolean()
					.optional()
					.describe('Pause for human approval and require review_patch'),
				high_risk_triggers: z
					.array(z.string())
					.optional()
					.describe('Explicit High-Risk Triggers requiring cross-family review and human approval'),
				effort: z
					.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
					.optional()
					.describe('Requested model effort level'),
				tier: z
					.enum(['cheap', 'standard', 'capable'])
					.optional()
					.describe(
						'Requested model tier override; defaults to the role profile tier raised by any domain floor',
					),
				domain: z
					.enum(['security', 'ui', 'data-migration', 'backend-api', 'research-docs', 'testing'])
					.optional()
					.describe(
						'Closed-set domain label; when absent a bounded classifier branch may infer it, fail-open to role defaults',
					),
				review_target_task_id: z
					.string()
					.optional()
					.describe('Author task ID to prevent collision in independent review / jury'),
				parent_run_id: z
					.string()
					.optional()
					.describe('Optional parent run ID (ignored when a Nesting Lease is active)'),
				exclude_agents: z.array(z.string()).optional(),
			},
			outputSchema: RootTaskEnvelopeMcpOutputSchema,
			_meta: buildMcpAppToolMeta(),
		},
		async (args) => {
			const cfgDoc = loadConfig();
			const activeLease = options.activeLease ?? null;
			const runtimeDepth = getRuntimeContext().depth;
			if (!activeLease && runtimeDepth >= cfgDoc.defaults.maxDepth) {
				return {
					isError: true,
					content: [{ type: 'text', text: 'Recursive delegation forbidden (maxDepth reached).' }],
				};
			}

			let safeCwd: string | undefined;
			if (args.cwd) {
				try {
					safeCwd = confinePath(
						args.cwd,
						process.cwd(),
						allowedWorkingRoots(cfgDoc.defaults.allowedRoots),
					);
				} catch (err) {
					return { isError: true, content: [{ type: 'text', text: toErrorMessage(err) }] };
				}
			}

			const parsedHarness = args.source_harness
				? HarnessIdSchema.safeParse(args.source_harness)
				: null;
			const sourceHarness: HarnessId = parsedHarness?.success ? parsedHarness.data : 'mcp';

			const contextId = args.session_id || randomUUID();
			return replyInTime(contextId, replyAfter(cfgDoc), async (hooks) => {
				const { ok, task, envelope } = await dispatchAndPersistTask(
					store,
					cfgDoc,
					{
						role: args.role,
						prompt: args.prompt,
						cwd: safeCwd,
						contextId,
						sourceHarness,
						route: args.route,
						contextMode: args.context_mode,
						effort: args.effort,
						tier: args.tier,
						domain: args.domain,
						reviewTargetTaskId: args.review_target_task_id,
						depth: activeLease ? activeLease.depth : runtimeDepth,
						parentRunId: activeLease ? activeLease.workerRunId : undefined,
						activeLease,
						constraints: args.constraints,
						targetFiles: args.target_files,
						deliverable: args.deliverable,
						decisionIds: args.decision_ids,
						highRiskTriggers: args.high_risk_triggers,
						isolate: args.isolate,
						requireApproval: args.require_approval,
						excludeAgents: args.exclude_agents,
					},
					hooks,
				);

				return structuredToolResult(
					envelope as unknown as Record<string, unknown>,
					!ok && task.state !== 'input-required',
				);
			});
		},
	);

	// 5. Tool: delegate_agent
	server.registerTool(
		'delegate_agent',
		{
			title: 'Delegate to Specific Agent',
			description:
				'Calls a specific backend agent directly and returns a structured CompactResultEnvelope or EscalationPayload.',
			inputSchema: {
				agent: z.string(),
				prompt: z.string().min(1),
				cwd: z.string().optional(),
				session_id: z.string().optional(),
				route: ExecutionRouteSchema.optional(),
				context_mode: ContextModeSchema.optional(),
				constraints: z.array(z.string()).optional(),
				target_files: z.array(z.string()).optional(),
				deliverable: z.string().optional(),
				tier: z.enum(['cheap', 'standard', 'capable']).optional(),
				domain: z
					.enum(['security', 'ui', 'data-migration', 'backend-api', 'research-docs', 'testing'])
					.optional(),
				isolate: z.boolean().optional(),
				force: z.boolean().optional(),
			},
			outputSchema: RootTaskEnvelopeMcpOutputSchema,
		},
		async (args) => {
			const cfgDoc = loadConfig();
			if (getRuntimeContext().depth >= cfgDoc.defaults.maxDepth) {
				return {
					isError: true,
					content: [{ type: 'text', text: 'Recursive delegation forbidden.' }],
				};
			}
			let safeCwd: string | undefined;
			if (args.cwd) {
				try {
					safeCwd = confinePath(
						args.cwd,
						process.cwd(),
						allowedWorkingRoots(cfgDoc.defaults.allowedRoots),
					);
				} catch (err) {
					return { isError: true, content: [{ type: 'text', text: toErrorMessage(err) }] };
				}
			}
			const contextId = args.session_id || randomUUID();
			return replyInTime(contextId, replyAfter(cfgDoc), async (hooks) => {
				const { ok, task, envelope } = await dispatchAndPersistTask(
					store,
					cfgDoc,
					{
						agent: args.agent,
						prompt: args.prompt,
						cwd: safeCwd,
						contextId,
						sourceHarness: 'mcp',
						route: args.route,
						contextMode: args.context_mode,
						tier: args.tier,
						domain: args.domain,
						constraints: args.constraints,
						targetFiles: args.target_files,
						deliverable: args.deliverable,
						isolate: args.isolate,
						force: Boolean(args.force),
					},
					hooks,
				);
				return structuredToolResult(
					envelope as unknown as Record<string, unknown>,
					!ok && task.state !== 'input-required',
				);
			});
		},
	);

	// 6. Tool: review_patch (supports selective hunk approval)
	server.registerTool(
		'review_patch',
		{
			title: 'Approve, Reject, or Revise Patch (Including Hunk-Level Selection)',
			description:
				'Resolves a paused isolated task (TASK_STATE_INPUT_REQUIRED), optionally for selected hunks only, and returns a structured outcome without inline diffs.',
			inputSchema: {
				task_id: z.string(),
				action: z.enum(['approve', 'reject', 'revise']),
				feedback: z.string().optional(),
				selected_hunks: z.array(z.string()).optional(),
			},
			outputSchema: ReviewPatchMcpOutputSchema,
			_meta: buildMcpAppToolMeta(),
		},
		async (args) => {
			const cfgDoc = loadConfig();
			try {
				return await replyInTime(
					args.task_id,
					replyAfter(cfgDoc),
					async (hooks) => {
						const outcome = await reviewPendingTaskPatch(
							store,
							cfgDoc,
							args.task_id,
							{
								action: args.action,
								actorHarness: 'mcp',
								feedback: args.feedback,
								selectedHunks: args.selected_hunks,
							},
							hooks,
						);
						const payload = {
							ok: outcome.ok,
							...(outcome.canceled !== undefined ? { canceled: outcome.canceled } : {}),
							action: args.action,
							taskId: outcome.task.id,
							state: outcome.task.state,
							statusText: outcome.message,
							changedFiles: outcome.task.pending?.changedFiles ?? outcome.envelope.changedFiles,
							envelope: outcome.envelope,
						};
						return structuredToolResult(payload, !outcome.ok);
					},
					(envelope) =>
						structuredToolResult({
							ok: true,
							action: args.action,
							taskId: args.task_id,
							state: envelope.status,
							statusText: envelope.summary,
							changedFiles: [],
							envelope: { ...envelope },
						}),
				);
			} catch (err) {
				return {
					isError: true,
					content: [{ type: 'text', text: toErrorMessage(err) }],
				};
			}
		},
	);

	// 7. Tool: hub_status
	server.registerTool(
		'hub_status',
		{
			title: 'Hub Status, Quotas, and Circuit Breakers',
			description:
				'Returns a structured JSON overview of roles, quotas, circuit breakers, telemetry, and Coordinator Context record counts.',
			inputSchema: {
				reset: z.string().optional(),
			},
			outputSchema: HubStatusPayloadSchema,
			_meta: buildMcpAppToolMeta(),
		},
		async (args) => {
			const cfgDoc = loadConfig();
			const resetMessage = args.reset ? store.resetBreaker(args.reset) : null;
			return structuredToolResult(store.buildStructuredStatus(cfgDoc, resetMessage));
		},
	);

	// 8. Tool: memory_query
	server.registerTool(
		'memory_query',
		{
			title: 'Query Unified Memory',
			description: 'Searches shared facts, decisions, and handoff records across all harnesses.',
			inputSchema: {
				search: z.string().optional(),
				scope: z.enum(['all', 'global', 'project', 'session', 'harness']).optional(),
				context_id: z.string().optional(),
				limit: z.number().int().min(1).max(100).optional(),
			},
		},
		async (args) => {
			const items = store.queryMemories({
				search: args.search,
				scope: args.scope,
				contextId: args.context_id,
				limit: args.limit ?? 20,
			});
			return {
				content: [{ type: 'text', text: JSON.stringify(items, null, 2) }],
			};
		},
	);

	// 9. Tool: memory_write
	server.registerTool(
		'memory_write',
		{
			title: 'Write to Unified Memory',
			description:
				'Stores a decision, constraint, or finding so it is available across all connected harnesses.',
			inputSchema: {
				title: z.string().min(2),
				content: z.string().min(2),
				scope: z.enum(['global', 'project', 'session', 'harness']).optional(),
				kind: z
					.enum(['fact', 'decision', 'handoff_summary', 'constraint', 'code_pattern'])
					.optional(),
				context_id: z.string().optional(),
				source_harness: z.string().optional(),
				tags: z.array(z.string()).optional(),
				pinned: z.boolean().optional(),
			},
		},
		async (args) => {
			const created = store.addMemory({
				title: args.title,
				content: args.content,
				scope: args.scope ?? 'project',
				kind: args.kind ?? 'fact',
				contextId: args.context_id ?? null,
				sourceHarness: (args.source_harness as HarnessId) || 'mcp',
				tags: args.tags ?? [],
				pinned: Boolean(args.pinned),
			});
			return {
				content: [{ type: 'text', text: JSON.stringify(created, null, 2) }],
			};
		},
	);

	// 10. Tool: session_handoff (with Semantic Compaction)
	server.registerTool(
		'session_handoff',
		{
			title: 'Cross-Harness Context Handoff',
			description:
				'Generates a structured portable handoff capsule (shared memory + recent steps) when switching between harnesses.',
			inputSchema: {
				context_id: z.string().min(1),
				from_harness: z.string(),
				to_harness: z.string(),
				reason: z.string().optional(),
				note: z.string().optional(),
				compact: z
					.boolean()
					.optional()
					.describe('Enable semantic compaction to save tokens (default true)'),
			},
			outputSchema: HandoffCapsulePayloadSchema,
		},
		async (args) => {
			const capsule = store.createHandoffCapsule({
				contextId: args.context_id,
				fromHarness: args.from_harness as HarnessId,
				toHarness: args.to_harness as HarnessId,
				reason: args.reason || 'Manual harness switch via MCP',
				note: args.note,
				compact: args.compact !== false,
			});
			const payload = {
				id: capsule.id,
				contextId: capsule.contextId,
				fromHarness: capsule.fromHarness,
				toHarness: capsule.toHarness,
				reason: capsule.reason,
				summary: capsule.summary,
				memoryCount: capsule.memoryCount,
				recentTurns: capsule.recentTurns,
				compacted: Boolean(capsule.compacted),
				savedTokensPercent: capsule.savedTokensPercent ?? 0,
				estimatedTokens: capsule.estimatedTokens ?? 0,
				createdAt: capsule.createdAt,
			};
			return structuredToolResult(payload);
		},
	);

	// 10b. Tools: task_list & task_inspect (Root Session progressive disclosure with blind-round lock)
	server.registerTool(
		'task_list',
		{
			title: 'List Tasks and Pending Escalations',
			description:
				'Returns a compact structured task list, worker run counts, and active blind review flags.',
			inputSchema: {
				limit: z.number().int().min(1).max(100).optional(),
				state: z
					.enum(['submitted', 'working', 'input-required', 'completed', 'failed', 'canceled'])
					.optional(),
				context_id: z.string().optional(),
			},
			outputSchema: TaskListResultSchema,
		},
		async (args) => {
			const tasks = store.listTaskSummaries({
				limit: args.limit,
				state: args.state,
				contextId: args.context_id,
			});
			return structuredToolResult({ tasks });
		},
	);

	server.registerTool(
		'task_inspect',
		{
			title: 'On-Demand Inspection of Worker Runs, Diffs, Provenance, and Review Rounds',
			description:
				'Progressive-disclosure inspection of Coordinator Context details (include_* flags default to false; preserves author anonymity during an active in_progress blind review round).',
			inputSchema: {
				task_id: z.string().optional(),
				run_id: z.string().optional(),
				dag_run_id: z.string().optional(),
				include_runs: z.boolean().optional(),
				include_transcript: z.boolean().optional(),
				transcript_offset: z.number().int().min(0).optional(),
				transcript_limit: z.number().int().min(256).max(65536).optional(),
				include_diff: z.boolean().optional(),
				file_path: z.string().optional(),
				include_provenance: z.boolean().optional(),
				include_reviews: z.boolean().optional(),
			},
			outputSchema: TaskInspectResultSchema,
		},
		async (args) => {
			if (!args.task_id && !args.run_id && !args.dag_run_id) {
				return {
					isError: true,
					content: [
						{
							type: 'text',
							text: 'At least one identifier (task_id, run_id, or dag_run_id) must be provided.',
						},
					],
				};
			}
			const inspected = store.inspectTask({
				taskId: args.task_id,
				runId: args.run_id,
				dagRunId: args.dag_run_id,
				includeRuns: args.include_runs,
				includeTranscript: args.include_transcript,
				transcriptOffset: args.transcript_offset,
				transcriptLimit: args.transcript_limit,
				includeDiff: args.include_diff,
				filePath: args.file_path,
				includeProvenance: args.include_provenance,
				includeReviews: args.include_reviews,
				enforceBlindLock: true,
			});
			if (!inspected) {
				return {
					isError: true,
					content: [{ type: 'text', text: 'Requested task, worker run, or DAG run not found.' }],
				};
			}
			return structuredToolResult(inspected as unknown as Record<string, unknown>);
		},
	);

	// 11. Tool: event_log_query
	server.registerTool(
		'event_log_query',
		{
			title: 'Query Unified Event Log',
			description:
				'Returns fallback, quota, patch approval, and handoff events from the shared SQLite log.',
			inputSchema: {
				harness: z.string().optional(),
				severity: z.enum(['all', 'info', 'success', 'warn', 'error']).optional(),
				limit: z.number().int().min(1).max(200).optional(),
			},
		},
		async (args) => {
			const events = store.queryEvents({
				harness: args.harness,
				severity: args.severity,
				limit: args.limit ?? 30,
			});
			return {
				content: [{ type: 'text', text: JSON.stringify(events, null, 2) }],
			};
		},
	);

	// 12. Tool: verify_audit_chain
	server.registerTool(
		'verify_audit_chain',
		{
			title: 'Verify Audit Log SHA-256 Hash Chain',
			description: 'Verifies cryptographic integrity of all entries in the events table.',
			inputSchema: {},
		},
		async () => {
			const report = store.verifyEventChain();
			return {
				content: [{ type: 'text', text: JSON.stringify(report, null, 2) }],
			};
		},
	);

	// 12b. Tool: guard_ledger_summary
	server.registerTool(
		'guard_ledger_summary',
		{
			title: 'Summarize Guard Ledger',
			description:
				'Read-only summary of guard hook events from every harness: blocks, asks, failed checks and repeated error signatures by harness, repo, check and day. Refreshes the hub cache from the ledger first.',
			inputSchema: {
				days: z.number().int().min(1).max(90).optional(),
				harness: z.string().max(40).optional(),
				repo: z.string().max(300).optional(),
				check: z.string().max(80).optional(),
			},
			annotations: { readOnlyHint: true },
		},
		async (args) => {
			const result = guardLedgerSummary(store, args);
			return {
				content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
			};
		},
	);

	// 12c. Tool: run_trace
	server.registerTool(
		'run_trace',
		{
			title: 'Trace a Run',
			description:
				'Read-only record of what the hub did with an unattended run and why: its state, whether it needs the user, saves, open questions and steps with their duration. Without a run id it lists the newest unattended runs and the supervised runs started with safe-<cli>, each with harness and session id.',
			inputSchema: {
				run: z.uuid().optional().describe('Id of an unattended run. Omit it to list runs.'),
				limit: z.number().int().min(1).max(200).optional().describe('Steps or runs. Default 20.'),
				before: z
					.number()
					.int()
					.min(1)
					.optional()
					.describe('Return steps older than this step number.'),
			},
			annotations: { readOnlyHint: true },
		},
		async ({ run, limit = 20, before }) => {
			importJournal(store.db, resolveHubPaths().supervisedRunsPath);
			const result = run ? traceJson(store.db, run, limit, before) : listRuns(store.db, limit);
			return { content: [{ type: 'text', text: JSON.stringify(result) }] };
		},
	);

	// 13. Tool: health_probe
	server.registerTool(
		'health_probe',
		{
			title: 'Run Active Health Probe',
			description:
				'Probes CLI binaries, warm daemons, and local LLM availability, and recovers HALF-OPEN circuit breakers.',
			inputSchema: {},
		},
		async () => {
			const cfg = loadConfig();
			const probe = await runActiveHealthProbes(
				cfg,
				(id) => store.checkBreaker(id).status,
				(id) => {
					store.recordSuccess(id);
				},
				(harness) => {
					try {
						return store.getRuntimeCatalogCache(harness as never)?.models ?? null;
					} catch {
						return null;
					}
				},
			);
			return {
				content: [{ type: 'text', text: JSON.stringify(probe, null, 2) }],
			};
		},
	);

	// 14. Tool: sync_instructions
	server.registerTool(
		'sync_instructions',
		{
			title: 'Sync Project Instructions (AGENTS.md / Copilot / OpenCode)',
			description:
				'Reads canonical AGENTS.md and .agents/ sources plus pinned shared memory to preview or update managed blocks without overwriting unmanaged prose.',
			inputSchema: {
				write: z
					.boolean()
					.optional()
					.describe('true to write to disk, false/omitted for a dry-run preview'),
				ids: z
					.array(z.enum(['agents-md', 'copilot-md', 'opencode-md']))
					.optional()
					.describe('Optional subset of targets to apply (agents-md, copilot-md, opencode-md)'),
			},
		},
		async (args) => {
			const cfg = loadConfig();
			const memories = store.queryMemories({ limit: 100 });
			if (args.write) {
				try {
					const res = applyProjectInstructionsSync(memories, cfg, process.cwd(), args.ids);
					return {
						content: [
							{
								type: 'text',
								text: JSON.stringify(
									{
										written: res.written,
										unchanged: res.unchanged,
										sources: res.sources,
									},
									null,
									2,
								),
							},
						],
					};
				} catch (err) {
					return {
						isError: true,
						content: [{ type: 'text', text: toErrorMessage(err) }],
					};
				}
			}
			const plan = buildProjectInstructionsPlan(memories, cfg, process.cwd());
			const preview = plan.targets
				.filter((t) => !args.ids?.length || args.ids.includes(t.id))
				.map((t) => ({
					id: t.id,
					targetFile: t.targetFile,
					status: t.status,
					...(t.error ? { error: t.error } : {}),
				}));
			return {
				content: [
					{
						type: 'text',
						text: JSON.stringify(
							{ dryRun: true, targets: preview, sources: plan.sources },
							null,
							2,
						),
					},
				],
			};
		},
	);

	// 14b. Tool: memory_hybrid_search
	server.registerTool(
		'memory_hybrid_search',
		{
			title: 'Hybrid FTS5 + Vector Memory Search',
			description:
				'Combines SQLite FTS5 BM25 full-text search with local vector cosine similarity.',
			inputSchema: {
				query: z.string().min(1),
				scope: z.enum(['all', 'global', 'project', 'session', 'harness']).optional(),
				include_stale: z.boolean().optional(),
				limit: z.number().int().min(1).max(50).optional(),
			},
		},
		async (args) => {
			const raw = store.hybridSearchMemories(args.query, {
				scope: args.scope,
				limit: args.limit ?? 15,
			});
			const results = args.include_stale === false ? raw.filter((r) => !r.entry.stale) : raw;
			return {
				content: [{ type: 'text', text: JSON.stringify(results, null, 2) }],
			};
		},
	);

	// 14c. Tool: memory_detect_stale
	server.registerTool(
		'memory_detect_stale',
		{
			title: 'Detect Stale and Expired Memory Facts',
			description:
				'Checks TTL expiration and changes to linked files in the git repository, marking stale entries.',
			inputSchema: {},
		},
		async () => {
			const report = store.detectStaleMemories(process.cwd());
			return {
				content: [{ type: 'text', text: JSON.stringify(report, null, 2) }],
			};
		},
	);

	// 14d. Tool: checkpoint_create & checkpoint_replay
	server.registerTool(
		'checkpoint_create',
		{
			title: 'Create Immutable Context Checkpoint',
			description:
				'Saves an immutable context snapshot (history, memory, latest event hash) for later replay.',
			inputSchema: {
				context_id: z.string().min(1),
				label: z.string().min(2).optional(),
				source_harness: z.string().optional(),
				note: z.string().optional(),
			},
		},
		async (args) => {
			const noteText = [args.label, args.note].filter(Boolean).join(' — ') || undefined;
			const cp = store.createCheckpoint({
				contextId: args.context_id,
				sourceHarness: (args.source_harness as HarnessId) || 'mcp',
				note: noteText,
			});
			return {
				content: [{ type: 'text', text: JSON.stringify(cp, null, 2) }],
			};
		},
	);

	server.registerTool(
		'checkpoint_replay',
		{
			title: 'Replay Checkpoint to Another Harness',
			description:
				'Creates a replay envelope without mutating the original checkpoint and restores missing memories for the target harness.',
			inputSchema: {
				checkpoint_id: z.string().min(1),
				target_harness: z.string().min(1),
			},
		},
		async (args) => {
			const replay = store.replayCheckpoint(args.checkpoint_id, args.target_harness as HarnessId);
			return {
				content: [{ type: 'text', text: JSON.stringify(replay, null, 2) }],
			};
		},
	);

	// 14e. Tool: routing_policy_evaluate
	server.registerTool(
		'routing_policy_evaluate',
		{
			title: 'Evaluate Routing Policy DSL',
			description:
				'Evaluates active rules by file globs and prompt, returning target role, sandbox, and network policy.',
			inputSchema: {
				prompt: z.string().min(1),
				role: z.string().optional(),
				target_files: z.array(z.string()).optional(),
			},
		},
		async (args) => {
			const cfg = loadConfig();
			const decision = evaluateRoutingPolicy(store.listRoutingPolicies(), cfg, {
				requestedRole: args.role,
				prompt: args.prompt,
				targetFiles: args.target_files,
			});
			return {
				content: [{ type: 'text', text: JSON.stringify(decision, null, 2) }],
			};
		},
	);

	// 15. MCP Prompts shared across harnesses
	server.registerPrompt(
		'cross-harness-handoff',
		{
			title: 'Cross-Harness Handoff Checklist',
			description:
				'Structured prompt for safely taking over an in-progress task from another harness.',
			argsSchema: {
				context_id: z.string(),
				target_harness: z.string(),
			},
		},
		async ({ context_id, target_harness }) => {
			const capsule = store.createHandoffCapsule({
				contextId: context_id,
				fromHarness: 'mcp',
				toHarness: target_harness as HarnessId,
				reason: 'MCP prompt handoff',
				compact: true,
			});
			return {
				messages: [
					{
						role: 'user',
						content: {
							type: 'text',
							text: `${capsule.promptEnvelope}\n\nContinue the task without losing context and keep every file edit inside an isolated worktree.`,
						},
					},
				],
			};
		},
	);

	for (const tpl of PROMPT_TEMPLATES) {
		const argsShape: Record<string, z.ZodTypeAny> = {};
		for (const arg of tpl.arguments) {
			argsShape[arg.name] = arg.required ? z.string().min(1) : z.string().optional();
		}
		server.registerPrompt(
			tpl.id,
			{
				title: tpl.title,
				description: tpl.description,
				argsSchema: argsShape,
			},
			async (args) => {
				const rendered = tpl.render(
					Object.fromEntries(
						Object.entries(args as Record<string, unknown>).map(([k, v]) => [k, String(v ?? '')]),
					),
				);
				return {
					messages: [
						{
							role: 'user',
							content: { type: 'text', text: rendered },
						},
					],
				};
			},
		);
	}

	// Sandbox, DAG Orchestrator, Best-of-N, and A2A Federation MCP Tools
	server.registerTool(
		'sandbox_config_get',
		{
			title: 'Sandbox Backend Configuration (srt / microsandbox / container)',
			description:
				'Returns the active sandbox configuration (srt, microsandbox, docker, podman, seatbelt, bwrap) and host binary availability probes.',
			inputSchema: {},
		},
		async () => {
			const cfgDoc = loadConfig();
			const sandboxConfig = store.getSandboxConfig(cfgDoc.defaults.sandboxConfig);
			const probes = probeSandboxBackends(sandboxConfig);
			return {
				content: [
					{
						type: 'text',
						text: JSON.stringify({ sandboxConfig, probes }, null, 2),
					},
				],
			};
		},
	);

	server.registerTool(
		'dag_execute',
		{
			title: 'Run hierarchical DAG orchestrator',
			description:
				'Decomposes a complex goal into parallel DAG waves with deterministic lane ownership checks and returns a structured CompactResultEnvelope or EscalationPayload.',
			inputSchema: {
				objective: z.string().trim().min(3).max(2000),
				context_id: z.string().trim().min(1).max(120).optional(),
				task_type: z.enum(['feature', 'refactor', 'bugfix', 'sequential_plan']).optional(),
				abort_on_failure: z.boolean().optional(),
				nodes: z.array(DagNodeSpecSchema).min(1).max(16).optional(),
			},
			outputSchema: RootTaskEnvelopeMcpOutputSchema,
		},
		async ({ objective, context_id, task_type, abort_on_failure, nodes }) => {
			const cfgDoc = loadConfig();
			const activeLease = options.activeLease ?? null;
			const currentDepth = activeLease ? activeLease.depth : getRuntimeContext().depth;
			if (activeLease || currentDepth > 0) {
				const decision = assertCanNest({
					depth: currentDepth,
					maxDepth: cfgDoc.defaults.maxDepth,
					roleType: activeLease?.roleType ?? 'orchestrator',
					route: activeLease?.route ?? 'durable',
					readOnly: false,
					activeDescendants: activeLease
						? store.countNestedRunsForRootTask(activeLease.rootTaskId)
						: undefined,
					maxNestedRunsPerTask: cfgDoc.defaults.maxNestedRunsPerTask,
				});
				if (!decision.allowed) {
					return {
						isError: true,
						content: [{ type: 'text', text: decision.message }],
					};
				}
			}
			try {
				const contextId = context_id ?? `dag-${randomUUID().slice(0, 8)}`;
				return await replyInTime(contextId, replyAfter(cfgDoc), async (hooks) => {
					const run = await executeDagPlan(
						store,
						cfgDoc,
						{
							objective,
							contextId,
							taskType: task_type,
							abortOnFailure: abort_on_failure ?? true,
							nodes,
						},
						(nodeReq) =>
							runTaskWithIsolation(
								cfgDoc,
								{
									...nodeReq,
									depth: activeLease ? activeLease.depth : currentDepth,
									parentRunId: activeLease ? activeLease.workerRunId : nodeReq.parentRunId,
								},
								hooks,
							),
					);
					const envelope = buildDagRootEnvelope(run);
					return structuredToolResult(
						envelope as unknown as Record<string, unknown>,
						run.status !== 'completed' || Boolean(run.escalationReason),
					);
				});
			} catch (err) {
				return {
					isError: true,
					content: [{ type: 'text', text: toErrorMessage(err) }],
				};
			}
		},
	);

	server.registerTool(
		'best_of_n',
		{
			title: 'Run Best-of-N in isolated worktrees',
			description:
				'Runs N isolated attempts (default 3, max 5 without allow_large) against a deterministic sandboxed --eval command, cleans up losing worktrees, and stages the winner for review_patch approval.',
			inputSchema: {
				prompt: z.string().trim().min(3).max(4000),
				eval_cmd: z.string().trim().min(1).max(1000),
				n: z.number().int().min(1).max(100).optional(),
				allow_large: z.boolean().optional(),
				cwd: z.string().optional(),
				role: z.string().optional(),
				session_id: z.string().optional(),
				metric_regex: z.string().max(240).optional(),
				higher_is_better: z.boolean().optional(),
				eval_timeout_ms: z.number().int().min(100).max(600_000).optional(),
				require_approval: z.boolean().optional(),
			},
			outputSchema: RootTaskEnvelopeMcpOutputSchema,
		},
		async (args) => {
			const cfgDoc = loadConfig();
			let safeCwd: string | undefined;
			if (args.cwd) {
				try {
					safeCwd = confinePath(
						args.cwd,
						process.cwd(),
						allowedWorkingRoots(cfgDoc.defaults.allowedRoots),
					);
				} catch (err) {
					return { isError: true, content: [{ type: 'text', text: toErrorMessage(err) }] };
				}
			}
			const contextId = args.session_id || randomUUID();
			return replyInTime(contextId, replyAfter(cfgDoc), async (hooks) => {
				const outcome = await runBestOfN(
					store,
					cfgDoc,
					{
						prompt: args.prompt,
						evalCmd: args.eval_cmd,
						n: args.n,
						allowLarge: args.allow_large,
						cwd: safeCwd,
						role: args.role,
						contextId,
						sourceHarness: 'mcp',
						metricRegex: args.metric_regex,
						higherIsBetter: args.higher_is_better,
						evalTimeoutMs: args.eval_timeout_ms,
						requireApproval: args.require_approval,
					},
					{ hooks },
				);
				return structuredToolResult(
					outcome.envelope as unknown as Record<string, unknown>,
					!outcome.ok,
				);
			});
		},
	);

	server.registerTool(
		'federation_peers_list',
		{
			title: 'List Federated A2A Hubs',
			description:
				'Lists registered remote Agent Hub instances for federated A2A delegation, including health status and supported roles.',
			inputSchema: {},
		},
		async () => {
			const peers = store.listFederationPeers();
			return {
				content: [
					{
						type: 'text',
						text: JSON.stringify({ peers }, null, 2),
					},
				],
			};
		},
	);

	const advertisedTools = readAdvertisedTools({ method: 'tools/list' }, undefined);
	if (options.collectToolDefinitions) {
		options.collectToolDefinitions(advertisedTools);
	}
	if (toolLock) {
		const verified = verifyMcpToolCatalogAgainstLock(advertisedTools, toolLock);
		if (!verified.ok) {
			throw new McpToolLockError(verified.code, verified.message);
		}
	}

	// Attach session/listener state only after all registrations and lock checks pass,
	// so failed construction leaks no subscription session or store listener.
	subscribedUris = subscriptionRegistry.registerSession(sessionKey);
	const detachEventListener = store.onEvent((evt) => {
		if (!subscribedUris || subscribedUris.size === 0) return;
		const impacted = mapEventTypeToResourceUris(evt.eventType);
		for (const uri of impacted) {
			if (subscribedUris.has(uri)) {
				subscriptionRegistry.recordNotificationPushed();
				void server.server.sendResourceUpdated({ uri }).catch(() => {
					// client transport closed
				});
			}
		}
	});
	let closed = false;
	const originalClose = server.close.bind(server);
	server.close = async () => {
		if (closed) return;
		closed = true;
		detachEventListener();
		subscriptionRegistry.unregisterSession(sessionKey);
		return originalClose();
	};

	return server;
}

export async function startMcpStdio(publicBaseUrl = 'http://localhost:3000'): Promise<void> {
	const server = createAgentHubMcpServer(publicBaseUrl);
	const transport = new StdioServerTransport();
	await server.connect(transport);
}

/**
 * Stateless Streamable HTTP MCP handler for Express (`POST /mcp`).
 * Compatible with Claude Code, Antigravity, OpenCode, Pi Agent, GitHub Copilot, and MCP Inspector.
 */
export async function handleMcpHttpRequest(
	req: Request,
	res: Response,
	publicBaseUrl: string,
	options: { activeLease?: VerifiedLease | null; toolLock?: McpToolLockManifest } = {},
): Promise<void> {
	const activeLease = options.activeLease ?? null;
	if (activeLease && typeof req.body === 'object' && req.body !== null) {
		const entries = Array.isArray(req.body) ? req.body : [req.body];
		for (const entry of entries) {
			if (!entry || typeof entry !== 'object') continue;
			const rpc = entry as { id?: unknown; method?: string; params?: { name?: string } };
			if (rpc.method === 'tools/call') {
				const toolName = typeof rpc.params?.name === 'string' ? rpc.params.name : '';
				if (!defaultLeaseRegistry.isToolAllowed(activeLease, toolName)) {
					res.status(403).json({
						jsonrpc: '2.0',
						id: rpc.id ?? null,
						error: {
							code: -32003,
							message: `Tool "${toolName}" is not permitted for scoped Nesting Lease.`,
						},
					});
					return;
				}
			}
		}
	}

	const server = createAgentHubMcpServer(publicBaseUrl, {
		activeLease,
		...(options.toolLock ? { toolLock: options.toolLock } : {}),
	});
	const transport = new StreamableHTTPServerTransport({
		sessionIdGenerator: undefined,
	});

	let cleaned = false;
	const cleanup = () => {
		if (cleaned) return;
		cleaned = true;
		void transport.close();
		void server.close();
	};

	res.once('close', cleanup);

	try {
		await server.connect(transport);
		await transport.handleRequest(req, res, req.body);
	} catch (err) {
		cleanup();
		throw err;
	}
}
