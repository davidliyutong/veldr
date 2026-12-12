// Wire protocol declaration of the variable vault's machine side:
// vault.sock relays requests over agentproto's Op.Vault, so this protocol
// declares no plugin actions of its own; it registers the vault machine
// side with the agent's lifecycle (defineMachine).
import { defineProtocol } from '#shared/proto/protocol.ts';

/** The node's vault socket name in the instance's run directory (10 bytes,
 * within SOCKET_NAME_BYTES). */
export const VAULT_SOCKET = 'vault.sock';

export const vaultProtocol = defineProtocol('vault', {});
