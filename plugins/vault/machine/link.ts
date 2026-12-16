// The vault's MCP server (the mcp command) is started by the coding agents'
// CLIs under a stable path their configurations name, which outlives
// upgrades: <data dir>/bin/<slug>-mcp, a script running the link of the
// host's system and architecture beside it, which the agent points at its
// own executable when it starts (linkMCP).
import { posix } from 'node:path';
import { runDir } from '../../../backend/shared/host/hostdirs.ts';
import { SLUG, dataDir } from '../../../backend/shared/lib/brand.ts';
import { linkCommand, platformName } from '../../../backend/machine/links.ts';
import { VAULT_SOCKET } from '../protocol.ts';

/** The stable command's name in <data dir>/bin, which MCP configurations
 * name. */
export const MCP_LINK_NAME = `${SLUG}-mcp`;

/** The name of the link to the executable of a system and architecture
 * (uname -s, uname -m) beside the stable command: a home that hosts of
 * several architectures share has a link for each. */
export const platformLink = (system: string, arch: string): string => platformName(MCP_LINK_NAME, system, arch);

/** The stable command, a POSIX shell script that runs this host's
 * platformLink. */
export const MCP_LINK_SCRIPT = `#!/bin/sh
# The variable vault's MCP server: the agent of this host's system and
# architecture, linked beside this script.
exec "$(dirname "$0")/${MCP_LINK_NAME}-$(uname -s)-$(uname -m)" "$@"
`;

/** Whether the executable was started by the stable command's name or a
 * platform's link, which run the mcp command. */
export function isMcpLink(argv0: string): boolean {
  const b = posix.basename(argv0);
  return b === MCP_LINK_NAME || b.startsWith(MCP_LINK_NAME + '-');
}

/** The vault socket of the agent whose data directory holds the command at
 * argv0 (started as <data dir>/bin/<slug>-mcp or a platform's link beside
 * it), else of the instance's data directory in home: in that data
 * directory's runtime directory on this host (runDir). */
export function mcpSocketPath(argv0: string, home: string, instance: string): string {
  if (isMcpLink(argv0) && posix.isAbsolute(argv0) && posix.dirname(argv0) !== '.')
    return posix.join(runDir(posix.dirname(posix.dirname(argv0))), VAULT_SOCKET);
  return posix.join(runDir(posix.join(home, dataDir(instance))), VAULT_SOCKET);
}

/** Makes dir/<slug>-mcp the script that runs this host's platform link
 * (MCP_LINK_SCRIPT), and that link, beside it, a link to exe; each
 * replaced atomically (links.ts). */
export function linkMCP(dir: string, exe: string): Promise<void> {
  return linkCommand(dir, MCP_LINK_NAME, MCP_LINK_SCRIPT, exe);
}
