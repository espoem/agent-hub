import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  ANTIGRAVITY_UI_EXT_KEY,
  buildMcpAppResourceCsp,
  buildMcpAppToolMeta,
  createAgentHubMcpServer,
  MCP_APP_RESOURCE_URI,
  rewriteMcpAppHtmlAssetOrigins,
} from '../transports/mcpServer';
import { listHarnessConfigs } from './harnesses';
import { buildHarnessSyncPlan } from './sync';

test('Antigravity harness advertises MCP Apps (SEP-1865 + com.google.antigravity/ui) and split mcp_config.json', () => {
  const harnesses = listHarnessConfigs('http://localhost:3000', '/opt/hub/cli.ts');
  const agy = harnesses.find((h) => h.id === 'antigravity');
  assert.ok(agy, 'Antigravity harness descriptor must exist');
  assert.ok(
    agy.protocols.some((p) => p.includes('MCP Apps') && p.includes('com.google.antigravity/ui')),
    'Antigravity must list MCP Apps protocol with com.google.antigravity/ui extension',
  );

  const parsed = JSON.parse(agy.snippet) as {
    mcpServers: Record<string, Record<string, unknown>>;
  };
  assert.equal(parsed.mcpServers['agent-hub-http']?.serverUrl, 'http://localhost:3000/mcp');
  assert.equal(parsed.mcpServers['agent-hub-http']?.command, undefined);
  assert.equal(parsed.mcpServers['agent-hub-stdio'], undefined);
  assert.equal(Object.keys(parsed.mcpServers).length, 1);

  const plan = buildHarnessSyncPlan('http://localhost:3000', '/opt/hub/cli.ts');
  const agyPlan = plan.find((item) => item.harnessId === 'antigravity');
  assert.equal(agyPlan?.targetFile, '.agents/mcp_config.json');
});

test('MCP App CSP and HTML asset rewriter enforce bare origins for opaque sandboxed iframes', () => {
  const csp = buildMcpAppResourceCsp('http://localhost:3000/mcp/subpath?x=1');
  assert.deepEqual(csp.connectDomains, ['http://localhost:3000']);
  assert.ok(csp.resourceDomains.includes('http://localhost:3000'));
  assert.ok(csp.resourceDomains.every((origin) => !origin.endsWith('/')));

  const rawHtml =
    '<script type="module" src="/assets/mcpApp-123.js"></script><link rel="stylesheet" href="/assets/app.css">';
  const rewritten = rewriteMcpAppHtmlAssetOrigins(rawHtml, 'http://localhost:3000/custom');
  assert.ok(rewritten.includes('src="http://localhost:3000/assets/mcpApp-123.js"'));
  assert.ok(rewritten.includes('href="http://localhost:3000/assets/app.css"'));

  const meta = buildMcpAppToolMeta({
    antigravityEntrypoints: [
      { type: 'aux_pane', title: 'Agent Hub Panel' },
      { type: 'global', title: 'Agent Hub' },
    ],
  });
  assert.deepEqual(meta[ANTIGRAVITY_UI_EXT_KEY], {
    entrypoints: [
      { type: 'aux_pane', title: 'Agent Hub Panel' },
      { type: 'global', title: 'Agent Hub' },
    ],
  });
});

test('MCP server exposes Antigravity aux_pane/global entrypoints, inline tools, CSP resource, and hub_app_state over JSON-RPC', async () => {
  const server = createAgentHubMcpServer('http://localhost:3000');
  const client = new Client({ name: 'antigravity-test-host', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await server.connect(serverTransport);
  await client.connect(clientTransport);

  try {
    const toolsRes = await client.listTools();
    const openPanel = toolsRes.tools.find((t) => t.name === 'open_control_panel');
    assert.ok(openPanel, 'open_control_panel tool must be listed');
    const openMeta = openPanel._meta as Record<string, unknown> | undefined;
    assert.deepEqual((openMeta?.ui as Record<string, unknown> | undefined)?.resourceUri, MCP_APP_RESOURCE_URI);
    const agyExt = openMeta?.[ANTIGRAVITY_UI_EXT_KEY] as
      | { entrypoints?: Array<{ type: string; title?: string }> }
      | undefined;
    assert.deepEqual(
      agyExt?.entrypoints?.map((e) => e.type),
      ['aux_pane', 'global'],
    );

    const delegateTool = toolsRes.tools.find((t) => t.name === 'delegate_role');
    const delegateMeta = delegateTool?._meta as Record<string, unknown> | undefined;
    assert.equal((delegateMeta?.ui as Record<string, unknown> | undefined)?.resourceUri, MCP_APP_RESOURCE_URI);
    assert.equal(
      delegateMeta?.[ANTIGRAVITY_UI_EXT_KEY],
      undefined,
      'Inline chat tools should not set aux_pane/global entrypoints so they render inline in Antigravity chat',
    );

    const appStateTool = toolsRes.tools.find((t) => t.name === 'hub_app_state');
    assert.deepEqual(
      ((appStateTool?._meta as Record<string, unknown> | undefined)?.ui as Record<string, unknown> | undefined)
        ?.visibility,
      ['app'],
    );

    const resourcesRes = await client.listResources();
    const uiRes = resourcesRes.resources.find((r) => r.uri === MCP_APP_RESOURCE_URI);
    assert.ok(uiRes, 'ui:// MCP App resource must be registered');
    assert.equal(uiRes.mimeType, 'text/html;profile=mcp-app');

    const readRes = await client.readResource({ uri: MCP_APP_RESOURCE_URI });
    const first = readRes.contents[0] as { mimeType?: string; _meta?: { ui?: { csp?: { connectDomains?: string[] } } } };
    assert.equal(first.mimeType, 'text/html;profile=mcp-app');
    assert.deepEqual(first._meta?.ui?.csp?.connectDomains, ['http://localhost:3000']);

    const stateCall = await client.callTool({ name: 'hub_app_state', arguments: {} });
    const textContent = (stateCall.content as Array<{ type: string; text?: string }>)[0]?.text;
    assert.ok(textContent, 'hub_app_state must return JSON text payload');
    const parsedState = JSON.parse(textContent) as { backends: unknown[]; pendingApprovals: unknown[] };
    assert.ok(Array.isArray(parsedState.backends) && parsedState.backends.length > 0);
    assert.ok(Array.isArray(parsedState.pendingApprovals));
  } finally {
    await client.close();
    await server.close();
  }
});
