// The collab-mcp command of the command line (hosts/bun/main.ts):
//
//	<slug> collab-mcp --session ID --socket PATH
//
// The collaboration MCP server (stdio) of a collaborating chat's agent
// (docs/features/47-agent-collab.md): the chat host gives the agent this
// build's command for its agent session (collabMcpServer), which asks the
// node through PATH, the instance's run directory's collab.sock
// (#features/collab/machine/mcp.ts). It ends when its standard input closes
// or on SIGTERM, SIGINT or SIGHUP. Status 2: a wrong command line; 1: a
// line longer than the server takes.
import { posix } from 'node:path';
import { parseArgs } from 'node:util';
import { HUB_BIN } from '#shared/lib/brand.ts';
import { selfCommand } from '#machine/self.ts';
import { SERVER_NAME, SOCKET_NAME, dialSocket, serveCollabMcp } from '#features/collab/machine/mcp.ts';
import type { McpServer } from '#features/chat/machine/adapter.ts';

const USAGE = `usage: ${HUB_BIN} collab-mcp --session ID --socket PATH

The agent collaboration MCP server (stdio) of a chat's agent.

  --session ID   the agent session the calls act as (the chat's id)
  --socket PATH  the node's collaboration socket (collab.sock in the
                 instance's run directory)
`;

/** How long an agent waits for one collaboration call: the hub bounds each
 * (an approval at most 600 s, then a wait for an agent's reply at most
 * 600 s), and an agent's own default (Codex's 60 s) would end those
 * first. */
export const TOOL_TIMEOUT_SEC = 1500;

/** How long an agent waits for the server to start and list its tools,
 * where its configuration says it (Codex, whose own 10 s is less than the
 * server waits for the node and its hub: LIST_WAIT_MS). */
export const STARTUP_TIMEOUT_SEC = 30;

/** The collaboration MCP server the chat host gives a collaborating chat's
 * agent for the agent session of the chat (chatproto Request.collab): this
 * build's collab-mcp command on run's collab.sock. */
export function collabMcpServer(run: string, session: string, command: readonly string[] = selfCommand()): McpServer {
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
  const ac = new AbortController();
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(sig, () => ac.abort());
  try {
    await serveCollabMcp({ dial: dialSocket(socket), session }, process.stdin, process.stdout, ac.signal);
    return 0;
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n`);
    return 1;
  }
}
