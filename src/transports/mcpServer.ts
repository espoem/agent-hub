import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
	SubscribeRequestSchema,
	UnsubscribeRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { RESOURCE_MIME_TYPE, RESOURCE_URI_META_KEY } from '@modelcontextprotocol/ext-apps/server';
import type { Request, Response } from 'express';
import { z } from 'zod';
import {
	buildDagRootEnvelope,
	HandoffCapsulePayloadSchema,
	HubStatusPayloadSchema,
	ReviewPatchMcpOutputSchema,
	RootTaskEnvelopeMcpOutputSchema,
	TaskInspectResultSchema,
	TaskListResultSchema,
} from '../core/contextFirewall';
import { runBestOfN } from '../core/bestOfN';
import { DagNodeSpecSchema, executeDagPlan } from '../core/dag';
import { HarnessIdSchema, toErrorMessage } from '../core/errors';
import { assertCanNest, defaultLeaseRegistry, type VerifiedLease } from '../core/nestingLease';
import { ContextModeSchema, ExecutionRouteSchema } from '../core/orchestrationConfig';
import { parseUnifiedDiffHunks } from '../core/patchReview';
import { evaluateRoutingPolicy } from '../core/policies';
import { runTaskWithIsolation } from '../core/runner';
import { confinePath, probeSandboxBackends } from '../core/sandbox';
import { getRuntimeContext, loadConfig, store } from '../core/store';
import {
	applyProjectInstructionsSync,
	buildProjectInstructions,
	PROMPT_TEMPLATES,
	runActiveHealthProbes,
} from '../core/sync';
import { dispatchAndPersistTask, reviewPendingTaskPatch } from '../core/taskService';
import type { HarnessId } from '../core/types';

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
<html lang="cs">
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

export function createAgentHubMcpServer(
	publicBaseUrl = 'http://localhost:3000',
	options: { activeLease?: VerifiedLease | null } = {},
): McpServer {
	const sessionKey = `mcp-${randomUUID().slice(0, 8)}`;
	const subscribedUris = subscriptionRegistry.registerSession(sessionKey);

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

	// IDEA-22: Bidirectional MCP Resource Subscriptions (explicit subscribe/unsubscribe + cleanup)
	server.server.setRequestHandler(SubscribeRequestSchema, async (req) => {
		const uri = req.params.uri;
		subscribedUris.add(uri);
		store.appendEvent({
			harness: 'mcp',
			eventType: 'mcp.resource_subscribed',
			severity: 'info',
			message: `MCP klient (${sessionKey}) přihlášen k živým změnám zdroje ${uri}.`,
			metadata: { sessionKey, uri },
		});
		return {};
	});

	server.server.setRequestHandler(UnsubscribeRequestSchema, async (req) => {
		subscribedUris.delete(req.params.uri);
		return {};
	});

	const detachEventListener = store.onEvent((evt) => {
		if (subscribedUris.size === 0) return;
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
				'Interaktivní MCP App ovládací panel pro koordinaci agentů, schvalování diffů, paměť a log událostí (SEP-1865 + com.google.antigravity/ui).',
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
			title: 'Jednotná paměť Agent Hubu',
			description:
				'Aktuální sdílená paměť napříč všemi harnessy (Claude Code, Antigravity, OpenCode, Pi, Copilot).',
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
			title: 'Jednotný log událostí',
			description: 'Posledních 50 událostí ze sdílené SQLite WAL databáze.',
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
			title: 'Živý stav Circuit Breakerů & Kvót',
			description: 'Aktuální stav circuit breakerů a kvót napříč agenty (podporuje MCP subscribe).',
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
			title: 'Čekající patche ke schválení (INPUT_REQUIRED)',
			description:
				'Seznam izolovaných diffů čekajících na hunk-level review (podporuje MCP subscribe).',
			mimeType: 'application/json',
		},
		async () => ({
			contents: [
				{
					uri: 'patches://agent-hub/pending',
					mimeType: 'application/json',
					text: JSON.stringify(
						store.listTasks(30).filter((t) => t.state === 'input-required'),
						null,
						2,
					),
				},
			],
		}),
	);

	// 3. Tool: open_control_panel (MCP App launcher — Antigravity side panel aux_pane + sidebar global)
	server.registerTool(
		'open_control_panel',
		{
			title: 'Otevřít Agent Hub MCP App',
			description:
				'Zobrazí interaktivní SolidJS 2.x MCP App panel pro sledování fallbacků, schvalování diffů a jednotnou paměť (v Antigravity jako side panel aux_pane i celoobrazovkový sidebar global).',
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
			const cfgDoc = loadConfig();
			store.appendEvent({
				harness: 'mcp',
				eventType: 'mcp.app_opened',
				severity: 'info',
				message: `MCP App control panel otevřen (tab: ${tab ?? 'overview'}).`,
			});
			return {
				content: [
					{
						type: 'text',
						text: store.formatStatus(cfgDoc),
					},
				],
			};
		},
	);

	// 3b. Tool: hub_app_state (App-only live snapshot for sandboxed MCP App iframes via tools/call)
	server.registerTool(
		'hub_app_state',
		{
			title: 'Načíst stav Agent Hubu pro MCP App UI',
			description:
				'Vrací kompaktní JSON snímek agentů, čekajících patchů včetně parsovaných hunků, paměti, checkpointů a událostí pro MCP App rozhraní.',
			inputSchema: {},
			_meta: buildMcpAppToolMeta({ visibility: ['app'] }),
		},
		async () => {
			const cfgDoc = loadConfig();
			const pendingApprovals = store.listTasks(30).filter((t) => t.state === 'input-required');
			const hunksByTask: Record<string, ReturnType<typeof parseUnifiedDiffHunks>> = {};
			for (const task of pendingApprovals) {
				const diff = task.pending?.diff || task.diffText || '';
				hunksByTask[task.id] = diff ? parseUnifiedDiffHunks(diff) : [];
			}
			const activeBlindReviewTaskIds = store.listActiveBlindReviewTaskIds();
			const recentRunsCount = store.listWorkerRuns({ limit: 200 }).length;
			const snapshot = {
				backends: Object.keys(cfgDoc.backends).map((id) => ({
					id,
					breaker: store.checkBreaker(id),
				})),
				pendingApprovals,
				memoriesCount: store.queryMemories({ limit: 200 }).length,
				checkpointsCount: store.listCheckpoints(100).length,
				recentRunsCount,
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
			title: 'Delegovat úkol podle role',
			description:
				'Deleguje úkol podle role (architect, implementer, scout, reviewer) s izolací Coordinator Contextu a vrací strukturovaný CompactResultEnvelope nebo EscalationPayload bez raw diffů a logů.',
			inputSchema: {
				role: z.string().describe('Název role (architect, implementer, scout, reviewer)'),
				prompt: z.string().min(1).describe('Zadání úkolu'),
				cwd: z.string().optional().describe('Pracovní adresář projektu'),
				session_id: z
					.string()
					.optional()
					.describe('ID sdíleného kontextu pro multi-turn a cross-harness handoff'),
				source_harness: z
					.string()
					.optional()
					.describe(
						'Zdrojový harness (claude-code, antigravity, opencode, pi, copilot, amp, codex)',
					),
				route: ExecutionRouteSchema.optional().describe(
					'Cesta provedení: inline | ephemeral | durable',
				),
				context_mode: ContextModeSchema.optional().describe(
					'Firewall režim kontextu: minimal_handoff | decision_context | independent_review | blind_eval',
				),
				constraints: z
					.array(z.string())
					.optional()
					.describe('Seznam závazných omezení pro pracovníka'),
				target_files: z.array(z.string()).optional().describe('Očekávané cílové soubory'),
				deliverable: z.string().optional().describe('Očekávaný strukturovaný výstup'),
				decision_ids: z
					.array(z.string())
					.optional()
					.describe('ID rozhodnutí z paměti předávaných v režimu decision_context'),
				isolate: z.boolean().optional().describe('Spustit v izolovaném git worktree + OS sandboxu'),
				require_approval: z
					.boolean()
					.optional()
					.describe('Pozastavit v INPUT_REQUIRED a vyžadovat review_patch'),
				effort: z
					.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
					.optional()
					.describe('Požadovaná úroveň effortu modelu'),
				review_target_task_id: z
					.string()
					.optional()
					.describe('ID úkolu autora pro vyloučení kolize u nezávislého review / poroty'),
				parent_run_id: z
					.string()
					.optional()
					.describe('Volitelné ID rodičovského běhu (ignorováno při aktivním Nesting Lease)'),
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
					content: [{ type: 'text', text: 'Rekurzivní delegace zakázána (maxDepth dosažen).' }],
				};
			}

			let safeCwd: string | undefined;
			if (args.cwd) {
				try {
					safeCwd = confinePath(args.cwd, process.cwd());
				} catch (err) {
					return { isError: true, content: [{ type: 'text', text: toErrorMessage(err) }] };
				}
			}

			const parsedHarness = args.source_harness
				? HarnessIdSchema.safeParse(args.source_harness)
				: null;
			const sourceHarness: HarnessId = parsedHarness?.success ? parsedHarness.data : 'mcp';

			const { ok, task, envelope } = await dispatchAndPersistTask(store, cfgDoc, {
				role: args.role,
				prompt: args.prompt,
				cwd: safeCwd,
				contextId: args.session_id || randomUUID(),
				sourceHarness,
				route: args.route,
				contextMode: args.context_mode,
				effort: args.effort,
				reviewTargetTaskId: args.review_target_task_id,
				depth: activeLease ? activeLease.depth : runtimeDepth,
				parentRunId: activeLease ? activeLease.workerRunId : undefined,
				activeLease,
				constraints: args.constraints,
				targetFiles: args.target_files,
				deliverable: args.deliverable,
				decisionIds: args.decision_ids,
				isolate: args.isolate,
				requireApproval: args.require_approval,
				excludeAgents: args.exclude_agents,
			});

			return structuredToolResult(
				envelope as unknown as Record<string, unknown>,
				!ok && task.state !== 'input-required',
			);
		},
	);

	// 5. Tool: delegate_agent
	server.registerTool(
		'delegate_agent',
		{
			title: 'Zavolat konkrétního agenta',
			description:
				'Zavolá přímo konkrétního backend agenta a vrátí strukturovaný CompactResultEnvelope nebo EscalationPayload.',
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
					content: [{ type: 'text', text: 'Rekurzivní delegace zakázána.' }],
				};
			}
			let safeCwd: string | undefined;
			if (args.cwd) {
				try {
					safeCwd = confinePath(args.cwd, process.cwd());
				} catch (err) {
					return { isError: true, content: [{ type: 'text', text: toErrorMessage(err) }] };
				}
			}
			const { ok, task, envelope } = await dispatchAndPersistTask(store, cfgDoc, {
				agent: args.agent,
				prompt: args.prompt,
				cwd: safeCwd,
				contextId: args.session_id || randomUUID(),
				sourceHarness: 'mcp',
				route: args.route,
				contextMode: args.context_mode,
				constraints: args.constraints,
				targetFiles: args.target_files,
				deliverable: args.deliverable,
				isolate: args.isolate,
				force: Boolean(args.force),
			});
			return structuredToolResult(
				envelope as unknown as Record<string, unknown>,
				!ok && task.state !== 'input-required',
			);
		},
	);

	// 6. Tool: review_patch (supports IDEA-13 selective hunk approval)
	server.registerTool(
		'review_patch',
		{
			title: 'Schválit, zamítnout nebo revidovat patch (včetně hunk-level výběru)',
			description:
				'Vyřídí pozastavený izolovaný úkol (TASK_STATE_INPUT_REQUIRED), volitelně jen pro vybrané hunky, a vrátí strukturovaný výsledek bez inline diffů.',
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
				const outcome = await reviewPendingTaskPatch(store, cfgDoc, args.task_id, {
					action: args.action,
					actorHarness: 'mcp',
					feedback: args.feedback,
					selectedHunks: args.selected_hunks,
				});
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
			title: 'Stav hubu, kvóty a circuit breakery',
			description:
				'Vrátí strukturovaný JSON přehled rolí, kvót, circuit breakerů, telemetrie a počtů záznamů v Coordinator Contextu.',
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
			title: 'Dotaz do jednotné paměti',
			description: 'Vyhledá sdílená fakta, rozhodnutí a handoff záznamy ze všech harnessů.',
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
			title: 'Zapsat do jednotné paměti',
			description:
				'Uloží rozhodnutí, omezení nebo poznatek tak, aby byl dostupný ve všech připojených harnessech.',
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

	// 10. Tool: session_handoff (with IDEA-06 Semantic Compaction)
	server.registerTool(
		'session_handoff',
		{
			title: 'Přenos kontextu mezi harnessy',
			description:
				'Vygeneruje strukturovanou přenosnou handoff kapsli (sdílená paměť + poslední kroky) při přepnutí mezi harnessy.',
			inputSchema: {
				context_id: z.string().min(1),
				from_harness: z.string(),
				to_harness: z.string(),
				reason: z.string().optional(),
				note: z.string().optional(),
				compact: z
					.boolean()
					.optional()
					.describe('Zapnout sémantickou kompresi pro úsporu tokenů (výchozí true)'),
			},
			outputSchema: HandoffCapsulePayloadSchema,
		},
		async (args) => {
			const capsule = store.createHandoffCapsule({
				contextId: args.context_id,
				fromHarness: args.from_harness as HarnessId,
				toHarness: args.to_harness as HarnessId,
				reason: args.reason || 'Manuální přepnutí harnessu přes MCP',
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
			title: 'Přehled úkolů a čekajících eskalací',
			description:
				'Vrátí kompaktní strukturovaný seznam úkolů, počty worker běhů a aktivní blind review příznaky.',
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
			title: 'On-demand inspekce worker běhů, diffů, provenience a review kol',
			description:
				'Progressive-disclosure inspekce detailů z Coordinator Contextu (výchozí hodnoty include_* jsou false; během aktivního in_progress blind review kola chrání anonymitu autorů).',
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
							text: 'Je nutné zadat alespoň jeden identifikátor (task_id, run_id nebo dag_run_id).',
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
					content: [{ type: 'text', text: 'Požadovaný úkol, běh nebo DAG run nenalezen.' }],
				};
			}
			return structuredToolResult(inspected as unknown as Record<string, unknown>);
		},
	);

	// 11. Tool: event_log_query
	server.registerTool(
		'event_log_query',
		{
			title: 'Číst jednotný log událostí',
			description:
				'Vrátí události fallbacků, kvót, schvalování patchů a handoffů ze sdíleného SQLite logu.',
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

	// 12. Tool: verify_audit_chain (IDEA-20)
	server.registerTool(
		'verify_audit_chain',
		{
			title: 'Ověřit SHA-256 hash-chain auditního logu',
			description: 'Ověří kryptografickou integritu všech záznamů v tabulce events.',
			inputSchema: {},
		},
		async () => {
			const report = store.verifyEventChain();
			return {
				content: [{ type: 'text', text: JSON.stringify(report, null, 2) }],
			};
		},
	);

	// 13. Tool: health_probe (IDEA-23)
	server.registerTool(
		'health_probe',
		{
			title: 'Spustit aktivní zdravotní sondu',
			description:
				'Prověří dostupnost CLI binárek, warm démonů, lokálního LLM a zotaví HALF-OPEN circuit breakery.',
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
			);
			return {
				content: [{ type: 'text', text: JSON.stringify(probe, null, 2) }],
			};
		},
	);

	// 14. Tool: sync_instructions (IDEA-16)
	server.registerTool(
		'sync_instructions',
		{
			title: 'Synchronizovat projektové instrukce (AGENTS.md / CLAUDE.md / Copilot)',
			description:
				'Vygeneruje náhled nebo zapíše instrukční soubory z připnuté sdílené paměti projektu.',
			inputSchema: {
				write: z
					.boolean()
					.optional()
					.describe('true pro zápis na disk, false/vynecháno pro dry-run náhled'),
			},
		},
		async (args) => {
			const cfg = loadConfig();
			const memories = store.queryMemories({ limit: 100 });
			if (args.write) {
				const res = applyProjectInstructionsSync(memories, cfg, process.cwd());
				return {
					content: [
						{
							type: 'text',
							text: JSON.stringify({ written: res.written, unchanged: res.unchanged }, null, 2),
						},
					],
				};
			}
			const preview = buildProjectInstructions(memories, cfg, process.cwd()).map((t) => ({
				id: t.id,
				targetFile: t.targetFile,
				status: t.status,
			}));
			return {
				content: [
					{ type: 'text', text: JSON.stringify({ dryRun: true, targets: preview }, null, 2) },
				],
			};
		},
	);

	// 14b. Tool: memory_hybrid_search (IDEA-03)
	server.registerTool(
		'memory_hybrid_search',
		{
			title: 'Hybridní FTS5 + vektorové hledání v paměti',
			description: 'Kombinuje SQLite FTS5 BM25 fulltext a lokální kosinovou podobnost vektorů.',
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

	// 14c. Tool: memory_detect_stale (IDEA-18)
	server.registerTool(
		'memory_detect_stale',
		{
			title: 'Detekovat zastaralé a expirované fakty v paměti',
			description:
				'Zkontroluje TTL a změny navázaných souborů v git repozitáři a označí zastaralé záznamy.',
			inputSchema: {},
		},
		async () => {
			const report = store.detectStaleMemories(process.cwd());
			return {
				content: [{ type: 'text', text: JSON.stringify(report, null, 2) }],
			};
		},
	);

	// 14d. Tool: checkpoint_create & checkpoint_replay (IDEA-02)
	server.registerTool(
		'checkpoint_create',
		{
			title: 'Vytvořit neměnný checkpoint kontextu',
			description:
				'Uloží neměnný snímek kontextu (historie, paměť, hash posledního eventu) pro pozdější replay.',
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
			title: 'Obnovit (replay) checkpoint do jiného harnessu',
			description:
				'Bez mutace původního checkpointu vytvoří replay obálku a obnoví chybějící paměti pro cílový harness.',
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

	// 14e. Tool: routing_policy_evaluate (IDEA-07)
	server.registerTool(
		'routing_policy_evaluate',
		{
			title: 'Vyhodnotit Routing Policy DSL',
			description:
				'Vyhodnotí aktivní pravidla podle globů souborů a promptu a vrátí cílovou roli, sandbox a síťovou politiku.',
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

	// 15. MCP Prompts shared across harnesses (IDEA-24)
	server.registerPrompt(
		'cross-harness-handoff',
		{
			title: 'Cross-Harness Handoff Checklist',
			description:
				'Strukturovaný prompt pro bezpečné převzetí rozdělaného úkolu z jiného harnessu.',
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
							text: `${capsule.promptEnvelope}\n\nPokračuj v úkolu bez ztráty kontextu a každý zásah do souborů drž v izolovaném worktree.`,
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

	// Group L MCP Tools: Configurable Sandbox (srt/microsandbox), DAG Orchestrator, A2A Federation
	server.registerTool(
		'sandbox_config_get',
		{
			title: 'Konfigurace Sandbox backendů (srt / microsandbox / container)',
			description:
				'Vrátí aktivní konfiguraci sandboxu (srt, microsandbox, docker, podman, seatbelt, bwrap) a výsledky dostupnosti binárek na hostiteli.',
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
				const run = await executeDagPlan(
					store,
					cfgDoc,
					{
						objective,
						contextId: context_id,
						taskType: task_type,
						abortOnFailure: abort_on_failure ?? true,
						nodes,
					},
					(nodeReq) =>
						runTaskWithIsolation(cfgDoc, {
							...nodeReq,
							depth: activeLease ? activeLease.depth : currentDepth,
							parentRunId: activeLease ? activeLease.workerRunId : nodeReq.parentRunId,
						}),
				);
				const envelope = buildDagRootEnvelope(run);
				return structuredToolResult(
					envelope as unknown as Record<string, unknown>,
					run.status !== 'completed' || Boolean(run.escalationReason),
				);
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
					safeCwd = confinePath(args.cwd, process.cwd());
				} catch (err) {
					return { isError: true, content: [{ type: 'text', text: toErrorMessage(err) }] };
				}
			}
			const outcome = await runBestOfN(store, cfgDoc, {
				prompt: args.prompt,
				evalCmd: args.eval_cmd,
				n: args.n,
				allowLarge: args.allow_large,
				cwd: safeCwd,
				role: args.role,
				contextId: args.session_id,
				sourceHarness: 'mcp',
				metricRegex: args.metric_regex,
				higherIsBetter: args.higher_is_better,
				evalTimeoutMs: args.eval_timeout_ms,
				requireApproval: args.require_approval,
			});
			return structuredToolResult(
				outcome.envelope as unknown as Record<string, unknown>,
				!outcome.ok,
			);
		},
	);

	server.registerTool(
		'federation_peers_list',
		{
			title: 'Seznam federovaných A2A hubů (IDEA-28)',
			description:
				'Vypíše registrované vzdálené instance Agent Hubu pro federovanou A2A delegaci včetně jejich zdravotního stavu a podporovaných rolí.',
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
	options: { activeLease?: VerifiedLease | null } = {},
): Promise<void> {
	const activeLease = options.activeLease ?? null;
	if (activeLease && typeof req.body === 'object' && req.body !== null) {
		const rpc = req.body as { id?: unknown; method?: string; params?: { name?: string } };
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

	const server = createAgentHubMcpServer(publicBaseUrl, { activeLease });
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
