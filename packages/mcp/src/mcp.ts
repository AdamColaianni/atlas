import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolRequestSchema, ErrorCode, McpError, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { INSTRUCTIONS } from './instructions.js';
import type { Session } from './session.js';
import { runTool, type Tool, type ToolOutcome } from './tool.js';
import { allTools } from './tools/index.js';

export const SERVER_NAME = 'atlas';
export const SERVER_VERSION = '0.2.0';

/** An MCP server for one client session. It knows nothing about the transport. */
export function createMcpServer(session: Session, tools: readonly Tool[] = allTools): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: INSTRUCTIONS });
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  // Registration gives the SDK each tool's name, description, and schema for tools/list.
  for (const tool of tools) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.input,
        annotations: { readOnlyHint: tool.kind === 'read', destructiveHint: false, openWorldHint: false },
      },
      async (input: unknown): Promise<CallToolResult> => toResult(await runTool(session, tool, input)),
    );
  }
  // Calls are handled here rather than by the SDK's default handler, so arguments that fail a
  // schema come back in the same `{ error: { code, message } }` shape as every other error.
  server.server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    const tool = byName.get(request.params.name);
    if (!tool) throw new McpError(ErrorCode.InvalidParams, `Tool ${request.params.name} not found`);
    return toResult(await runTool(session, tool, request.params.arguments ?? {}));
  });
  return server;
}

function toResult(outcome: ToolOutcome): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(outcome.payload) }], ...(outcome.ok ? {} : { isError: true }) };
}
