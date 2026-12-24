// The collab-mcp command of the command line (hosts/bun/main.ts):
//
//	<slug> collab-mcp --session ID --socket PATH
//
// The collaboration MCP server (stdio) of a collaborating chat's agent
// (docs/features/47-agent-collab.md): the chat host gives the agent this
// build's command for its agent session (collabMcpServer), which asks the
// node through PATH, the instance's run directory's collab.sock
// (plugins/collab/machine/mcp.ts). It ends when its standard input closes
// or on SIGTERM, SIGINT or SIGHUP. Status 2: a wrong command line; 1: a
// line longer than the server takes.
import { selfCommand } from '#machine/self.ts';
import type { McpServer } from '../../../plugins/chat/machine/adapter.ts';
import { buildCollabMcpServer, collabMcpCommand, STARTUP_TIMEOUT_SEC, TOOL_TIMEOUT_SEC } from './collabmcp-core.ts';

export { collabMcpCommand, STARTUP_TIMEOUT_SEC, TOOL_TIMEOUT_SEC };

/** The collaboration MCP server the chat host gives a collaborating chat's
 * agent for the agent session of the chat (chatproto Request.collab): this
 * build's collab-mcp command on run's collab.sock. */
export function collabMcpServer(run: string, session: string, command: readonly string[] = selfCommand()): McpServer {
  return buildCollabMcpServer(run, session, command);
}
