// The mcp command of the command line (hosts/bun/main.ts):
//
//	<slug> mcp [--instance NAME] [--socket PATH]
//
// and the same command without arguments when the executable is started by
// the stable command's name or a platform's link (<data dir>/bin/<slug>-mcp,
// plugins/vault/machine/link.ts isMcpLink): the vault's MCP server on stdio, asking the
// agent of that data directory (or of the instance) through its vault.sock.
// It ends when its standard input closes or on SIGTERM, SIGINT or SIGHUP,
// the commands it runs killed first. Status 2: a wrong command line; 1: no
// home directory, or a line longer than the server takes.
import { parseArgs } from 'node:util';
import { HUB_BIN, validInstance } from '#shared/lib/brand.ts';
import { userHomeDir } from '#shared/host/hostdirs.ts';
import { preloadNativeAddon } from '#shared/native/index.ts';
import { parentOf } from '#machine/sys/proc.ts';
import { dialMcpSocket } from '#machine/mcp.ts';
import { mcpSocketPath } from '../../../plugins/vault/machine/link.ts';
import { serveMcp } from '../../../plugins/vault/machine/mcp.ts';
import { runMcp } from './mcpStdio.ts';

const USAGE = `usage: ${HUB_BIN} mcp [--instance NAME] [--socket PATH]

The variable vault's MCP server (stdio), for coding agents' CLIs.

  --instance NAME  state instance whose agent to ask (see --instance of serve)
  --socket PATH    the agent's vault socket (default vault.sock in the data
                   directory's runtime directory)
`;

/** The name of the program that started this one (the CLI of a coding
 * agent: claude, codex, node…), as the kernel names it; "" when unknown. */
export function parentName(): string {
  return parentOf(process.ppid)?.name ?? '';
}

/** `mcp …`: argv after `mcp` (or after argv0 when started by a link's
 * name); the exit status. */
export async function mcpCommand(argv0: string, argv: string[]): Promise<number> {
  let flags;
  try {
    flags = parseArgs({
      args: argv,
      options: { instance: { type: 'string', default: '' }, socket: { type: 'string', default: '' } },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n${USAGE}`);
    return 2;
  }
  const instance = flags.instance ?? '';
  if (!validInstance(instance)) {
    process.stderr.write('--instance must be lowercase letters, digits and dashes\n');
    return 2;
  }
  let path = flags.socket ?? '';
  if (path === '') {
    try {
      path = mcpSocketPath(argv0, userHomeDir(), instance);
    } catch (e) {
      process.stderr.write(`${(e as Error).message}\n`);
      return 1;
    }
  }
  await preloadNativeAddon({ instance }).catch(() => {});
  return runMcp(serveMcp, { dial: dialMcpSocket(path), client: parentName(), terminal: process.env.HC_TERMINAL_ID ?? '' });
}
