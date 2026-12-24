// Pure Node-compatible core of collab-mcp shared by hosts/machine/collabmcp.ts
// and standalone chat-host.mjs (zero #machine/self.ts / Bun.* imports).
import { posix } from 'node:path';
import { parseArgs } from 'node:util';
import { HUB_BIN } from '#shared/lib/brand.ts';
import { dialMcpSocket } from '#machine/mcp.ts';
import { SERVER_NAME, SOCKET_NAME, serveCollabMcp } from '../../../plugins/collab/machine/mcp.ts';
import type { McpServer } from '../../../plugins/chat/machine/adapter.ts';
import { runMcp } from './mcpStdio.ts';

const USAGE = `usage: ${HUB_BIN} collab-mcp --session ID --socket PATH

The agent collaboration MCP server (stdio) of a chat's agent.

  --session ID   the agent session the calls act as (the chat's id)
  --socket PATH  the node's collaboration socket (collab.sock in the
                 instance's run directory)
`;

/** How long an agent waits for one collaboration call. */
export const TOOL_TIMEOUT_SEC = 1500;

/** How long an agent waits for the server to start and list its tools. */
export const STARTUP_TIMEOUT_SEC = 30;

/** Builds the collaboration MCP server descriptor for a chat session using an
 * explicit command prefix (e.g. `[nodeBin, chatHostMjs]` or `selfCommand()`). */
export function buildCollabMcpServer(run: string, session: string, command: readonly string[]): McpServer {
  return {
    name: SERVER_NAME,
    command: command[0]!,
    args: [...command.slice(1), 'collab-mcp', '--session', session, '--socket', posix.join(run, SOCKET_NAME)],
    env: {},
    toolTimeoutSec: TOOL_TIMEOUT_SEC,
    startupTimeoutSec: STARTUP_TIMEOUT_SEC,
  };
}

/** `collab-mcp …`: argv after `collab-mcp`; the exit status. */
export async function collabMcpCommand(argv: string[]): Promise<number> {
  let flags;
  try {
    flags = parseArgs({
      args: argv,
      options: { session: { type: 'string', default: '' }, socket: { type: 'string', default: '' } },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n${USAGE}`);
    return 2;
  }
  const session = flags.session ?? '';
  const socket = flags.socket ?? '';
  if (session === '' || socket === '') {
    process.stderr.write(USAGE);
    return 2;
  }
  return runMcp(serveCollabMcp, { dial: dialMcpSocket(socket), session });
}
