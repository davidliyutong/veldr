// Node publishes the stable MCP command and activates this listener on demand.
import { defineMachine, type MachineEnv } from '../../../backend/machine/feature.ts';
import { serveVault, type VaultSocketOptions } from './socket.ts';
import { vaultProtocol } from '../protocol.ts';

export interface VaultMachineOptions {
  /** How often the vault socket is checked (#machine/sockets.ts). */
  socketWatchMs?: number;
  /** Who connected to the socket (tests). */
  peerCred?: VaultSocketOptions['peerCred'];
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

    return {
      actions: {},
      async close() {
        await socket;
      },
    };
  });
}
