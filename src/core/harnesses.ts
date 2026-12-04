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
    configPath: '~/.claude.json nebo .mcp.json',
    handoffSupport: 'Nativní --resume + přenos přes session_handoff MCP nástroj (sdílený HTTP daemon)',
    fallbackRole: 'Primární architect / synthesizer s fallbackem na Antigravity & OpenCode při 5h kvótě',
    snippetLabel: '.mcp.json (Claude Code — jediný HTTP daemon)',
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
    configPath: '~/.gemini/antigravity/mcp_config.json nebo .agents/mcp_config.json',
    handoffSupport:
      'Podporovaná rozhraní dle Clause 6: headless agy -p (subagent), ACP, MCP Apps (inline, aux_pane, global) + sdílená SQLite paměť + A2A contextId',
    fallbackRole: 'Dlouhý kontext & plánování; přebírá úkoly po vyčerpání Claude nebo OpenCode',
    snippetLabel: 'mcp_config.json (Google Antigravity — jediný HTTP daemon + MCP Apps)',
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
    handoffSupport: 'Warm daemon (opencode serve --port 4096) + --session + sdílená paměť',
    fallbackRole: 'Rychlý primární implementer ve worktree sandboxu a člen council/race strategií',
    snippetLabel: 'opencode.json (OpenCode — jediný HTTP daemon)',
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
    handoffSupport: 'Bezproblémové pokračování přes --continue a přenosnou handoff kapsli',
    fallbackRole: 'Lehká rychlá execution vrstva s vysokou kvótou pro nepřetržitou práci',
    snippetLabel: '~/.pi/agent/mcp.json (Pi Agent — jediný HTTP daemon)',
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
    fallbackRole: 'Sekundární enterprise fallback vrstva přímo v IDE a CLI',
    snippetLabel: '.vscode/mcp.json (VS Code / GitHub Copilot — jediný HTTP daemon)',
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
    handoffSupport: 'MCP Streamable HTTP + sdílená SQLite paměť a session_handoff',
    fallbackRole: 'Rychlá execution a review vrstva s tier_map (rush / smart / deep)',
    snippetLabel: '~/.config/amp/settings.json (Amp — jediný HTTP daemon)',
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
    configPath: '~/.codex/config.toml nebo .codex/mcp.json',
    handoffSupport: 'MCP Streamable HTTP + sdílená SQLite paměť a řízený effort_map',
    fallbackRole: 'Specializovaná OpenAI execution a review vrstva s nastavitelným effortem',
    snippetLabel: '.codex/mcp.json (OpenAI Codex CLI — jediný HTTP daemon)',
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
    protocols: ['ACP JSON-RPC 2.0 (tenký bridge -> HTTP daemon)', 'session/request_permission'],
    cliBinary: 'node',
    configPath: 'settings.json (agent_servers)',
    handoffSupport: 'Nativní přepínání rolí v editoru + tenký ACP klient napojený na jediný HTTP daemon a sdílenou FIFO frontu',
    fallbackRole: 'Přímé obousměrné napojení IDE na běžící centrální daemon (s auto-startem)',
    snippetLabel: 'Zed / ACP Client Konfigurace (tenký bridge na HTTP daemon)',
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
