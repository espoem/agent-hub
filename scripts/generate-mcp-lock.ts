import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildMcpToolLockManifest, MCP_TOOL_LOCK_FILE } from '../src/core/mcpToolLock';
import { getPackageRoot } from '../src/core/daemon';
import { createAgentHubMcpServer } from '../src/transports/mcpServer';

let advertisedTools: unknown[] = [];
const server = createAgentHubMcpServer('http://localhost:3000', {
	toolLock: null,
	collectToolDefinitions: (tools) => {
		advertisedTools = tools;
	},
});
await server.close();

const manifest = buildMcpToolLockManifest(advertisedTools);
const outputPath = resolve(getPackageRoot(), MCP_TOOL_LOCK_FILE);
writeFileSync(outputPath, `${JSON.stringify(manifest, null, '\t')}\n`, 'utf8');
process.stdout.write(
	`Wrote ${Object.keys(manifest.tools).length} pinned MCP tools to ${outputPath}\n`,
);
