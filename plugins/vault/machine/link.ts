// The stable command runs the platform link in the same machine namespace.
import { posix } from 'node:path';
import { runDir } from '../../../backend/shared/host/hostdirs.ts';
import { SLUG, dataDir } from '../../../backend/shared/lib/brand.ts';
import { VAULT_SOCKET } from '../protocol.ts';

/** The stable command's name in <data dir>/bin, which MCP configurations
 * name. */
export const MCP_LINK_NAME = `${SLUG}-mcp`;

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
