// The variable vault's machine side: serves <run>/vault.sock and links
// <data dir>/bin/<slug>-mcp to the node's executable when running compiled.
import { realpath } from 'node:fs/promises';
import { posix } from 'node:path';
import { defineMachine, type MachineEnv } from '../../../backend/machine/feature.ts';
import { linkMCP } from './link.ts';
import { serveVault, type VaultSocketOptions } from './socket.ts';
import { vaultProtocol } from '../protocol.ts';

export interface VaultMachineOptions {
  /** How often the vault socket is checked (#machine/sockets.ts). */
  socketWatchMs?: number;
  /** Who connected to the socket (tests). */
  peerCred?: VaultSocketOptions['peerCred'];
  /** The executable <data dir>/bin/<slug>-mcp runs (defaults to env.exe). */
  exe?: string;
}

export function vaultMachine(opts: VaultMachineOptions = {}) {
  return defineMachine(vaultProtocol, (env: MachineEnv) => {
    const socket = serveVault({
      run: env.run,
      sessions: env.sessions,
      signal: env.signal,
      logger: env.logger,
      everyMs: opts.socketWatchMs,
      peerCred: opts.peerCred,
    }).catch((e) => env.logger(`vault: ${(e as Error).message}`));

    const exe = opts.exe ?? env.exe;
    const link = exe
      ? realpath(exe)
          .catch(() => exe)
          .then((real) => linkMCP(posix.join(env.base, 'bin'), real))
          .catch((e) => env.logger(`vault: ${(e as Error).message}`))
      : Promise.resolve();

    return {
      actions: {},
      async close() {
        await Promise.all([socket, link]);
      },
    };
  });
}
