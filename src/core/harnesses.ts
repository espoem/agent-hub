import { getHarnessTosPolicy } from './tosCompliance';
import type { HarnessId } from './types';

export interface HarnessAdapterDescriptor {
	id: HarnessId;
	name: string;
	vendor: string;
	protocols: string[];
	cliBinary: string;
	configPath: string;
	handoffSupport: string;
	fallbackRole: string;
	snippetLabel: string;
	snippetLanguage: 'json' | 'bash' | 'toml';
	generateSnippet: (hubUrl: string, hubCliPath: string) => string;
}

export const HARNESS_ADAPTERS: HarnessAdapterDescriptor[] = [
	{
		id: 'claude-code',
		name: 'Claude Code',
		vendor: 'Anthropic',
		protocols: ['MCP Streamable HTTP', 'MCP Apps'],
		cliBinary: 'claude',
		configPath: '~/.claude.json or .mcp.json',
		handoffSupport: 'Native --resume + transfer via session_handoff MCP tool (shared HTTP daemon)',
		fallbackRole:
			'Primary architect / synthesizer with fallback to Antigravity & OpenCode on 5h quota',
		snippetLabel: '.mcp.json (Claude Code — single HTTP daemon)',
		snippetLanguage: 'json',
		generateSnippet: (hubUrl) =>
			JSON.stringify(
				{
					mcpServers: {
						'agent-hub-http': {
							type: 'http',
							url: `${hubUrl}/mcp`,
						},
					},
				},
				null,
				2,
			),
	},
	{
		id: 'antigravity',
		name: 'Google Antigravity (agy)',
		vendor: 'Google',
		protocols: [
			'CLI headless (agy -p)',
			'MCP Streamable HTTP',
			'MCP Apps (SEP-1865 + com.google.antigravity/ui)',
			'ACP (Agent Client Protocol)',
			'A2A HTTP+SSE',
		],
		cliBinary: 'agy',
		configPath: '~/.gemini/antigravity/mcp_config.json or .agents/mcp_config.json',
		handoffSupport:
			'Supported interfaces per Clause 6: headless agy -p (subagent), ACP, MCP Apps (inline, aux_pane, global) + shared SQLite memory + A2A contextId',
		fallbackRole: 'Long context & planning; takes over tasks after Claude or OpenCode exhaustion',
		snippetLabel: 'mcp_config.json (Google Antigravity — single HTTP daemon + MCP Apps)',
		snippetLanguage: 'json',
		generateSnippet: (hubUrl) =>
			JSON.stringify(
				{
					mcpServers: {
						'agent-hub-http': {
							serverUrl: `${hubUrl}/mcp`,
						},
					},
				},
				null,
				2,
			),
	},
	{
		id: 'opencode',
		name: 'OpenCode',
		vendor: 'SST / OpenCode',
		protocols: ['MCP Streamable HTTP', 'ACP Bridge', 'Warm Daemon'],
		cliBinary: 'opencode',
		configPath: 'opencode.json',
		handoffSupport: 'Warm daemon (opencode serve --port 4096) + --session + shared memory',
		fallbackRole:
			'Fast primary implementer in worktree sandbox and member of council/race strategies',
		snippetLabel: 'opencode.json (OpenCode — single HTTP daemon)',
		snippetLanguage: 'json',
		generateSnippet: (hubUrl) =>
			JSON.stringify(
				{
					$schema: 'https://opencode.ai/config.json',
					mcp: {
						'agent-hub-http': {
							type: 'remote',
							url: `${hubUrl}/mcp`,
							enabled: true,
						},
					},
				},
				null,
				2,
			),
	},
	{
		id: 'pi',
		name: 'Pi Coding Agent',
		vendor: 'Pi',
		protocols: ['MCP Streamable HTTP', 'CLI --continue'],
		cliBinary: 'pi',
		configPath: '~/.pi/agent/mcp.json',
		handoffSupport: 'Seamless continuation via --continue and portable handoff capsule',
		fallbackRole: 'Lightweight fast execution layer with high quota for continuous work',
		snippetLabel: '~/.pi/agent/mcp.json (Pi Agent — single HTTP daemon)',
		snippetLanguage: 'json',
		generateSnippet: (hubUrl) =>
			JSON.stringify(
				{
					servers: {
						'agent-hub-http': {
							transport: 'streamable-http',
							url: `${hubUrl}/mcp`,
						},
					},
				},
				null,
				2,
			),
	},
	{
		id: 'copilot',
		name: 'GitHub Copilot',
		vendor: 'GitHub / Microsoft',
		protocols: ['MCP Streamable HTTP', 'MCP Apps', 'CLI'],
		cliBinary: 'copilot',
		configPath: '.vscode/mcp.json',
		handoffSupport: 'MCP App inline control panel + memory_query / session_handoff',
		fallbackRole: 'Secondary enterprise fallback layer directly in IDE and CLI',
		snippetLabel: '.vscode/mcp.json (VS Code / GitHub Copilot — single HTTP daemon)',
		snippetLanguage: 'json',
		generateSnippet: (hubUrl) =>
			JSON.stringify(
				{
					servers: {
						'agent-hub-http': {
							type: 'http',
							url: `${hubUrl}/mcp`,
						},
					},
				},
				null,
				2,
			),
	},
	{
		id: 'amp',
		name: 'Sourcegraph Amp',
		vendor: 'Sourcegraph',
		protocols: ['MCP Streamable HTTP', 'CLI'],
		cliBinary: 'amp',
		configPath: '~/.config/amp/settings.json',
		handoffSupport: 'MCP Streamable HTTP + shared SQLite memory and session_handoff',
		fallbackRole: 'Fast execution and review layer with tier_map (rush / smart / deep)',
		snippetLabel: '~/.config/amp/settings.json (Amp — single HTTP daemon)',
		snippetLanguage: 'json',
		generateSnippet: (hubUrl) =>
			JSON.stringify(
				{
					'amp.mcpServers': {
						'agent-hub-http': {
							url: `${hubUrl}/mcp`,
						},
					},
				},
				null,
				2,
			),
	},
	{
		id: 'codex',
		name: 'OpenAI Codex CLI',
		vendor: 'OpenAI',
		protocols: ['MCP Streamable HTTP', 'CLI'],
		cliBinary: 'codex',
		configPath: '~/.codex/config.toml or .codex/mcp.json',
		handoffSupport: 'MCP Streamable HTTP + shared SQLite memory and managed effort_map',
		fallbackRole: 'Specialized OpenAI execution and review layer with configurable effort',
		snippetLabel: '.codex/mcp.json (OpenAI Codex CLI — single HTTP daemon)',
		snippetLanguage: 'json',
		generateSnippet: (hubUrl) =>
			JSON.stringify(
				{
					mcpServers: {
						'agent-hub-http': {
							type: 'http',
							url: `${hubUrl}/mcp`,
						},
					},
				},
				null,
				2,
			),
	},
	{
		id: 'acp',
		name: 'ACP Editor (Zed / JetBrains / VS Code ACP)',
		vendor: 'Agent Client Protocol v1',
		protocols: ['ACP JSON-RPC 2.0 (thin bridge -> HTTP daemon)', 'session/request_permission'],
		cliBinary: 'node',
		configPath: 'settings.json (agent_servers)',
		handoffSupport:
			'Native role switching in editor + thin ACP client connected to the single HTTP daemon and shared FIFO queue',
		fallbackRole:
			'Direct bidirectional IDE connection to the running central daemon (with auto-start)',
		snippetLabel: 'Zed / ACP Client Configuration (thin bridge to HTTP daemon)',
		snippetLanguage: 'json',
		generateSnippet: (hubUrl, hubCliPath) =>
			JSON.stringify(
				{
					agent_servers: {
						'local-agent-hub': {
							command: 'node',
							args: [hubCliPath, '--acp'],
							env: {
								AGENT_HUB_URL: hubUrl,
								AGENT_HUB_DEBUG: '0',
							},
						},
					},
				},
				null,
				2,
			),
	},
];

export function listHarnessConfigs(hubUrl: string, hubCliPath: string) {
	return HARNESS_ADAPTERS.map((adapter) => ({
		id: adapter.id,
		name: adapter.name,
		vendor: adapter.vendor,
		protocols: adapter.protocols,
		cliBinary: adapter.cliBinary,
		configPath: adapter.configPath,
		handoffSupport: adapter.handoffSupport,
		fallbackRole: adapter.fallbackRole,
		snippetLabel: adapter.snippetLabel,
		snippetLanguage: adapter.snippetLanguage,
		snippet: adapter.generateSnippet(hubUrl, hubCliPath),
		tosPolicy: getHarnessTosPolicy(adapter.id),
	}));
}
