// Wire protocol declaration of the variable vault's machine side:
// vault.sock relays requests over agentproto's Op.Vault, so this protocol
// declares no plugin actions of its own; it registers the vault machine
// side with the agent's lifecycle (defineMachine).
import { VaultCode } from './shared/contract.ts';
import { defineProtocol } from '../../backend/shared/proto/protocol.ts';

/** The node's vault socket name in the instance's run directory (10 bytes,
 * within SOCKET_NAME_BYTES). */
export const VAULT_SOCKET = 'vault.sock';

export const vaultProtocol = defineProtocol('vault', {});

/** Public HTTP/protocol error codes emitted by the variable vault feature. */
export const ERROR_CODES = [
  'app_generic',
  'app_too_long',
  'bad_file',
  'bad_request',
  'busy',
  'corrupt',
  'denied',
  'exists',
  'failed',
  'file_passphrase',
  'file_version',
  'full',
  'has_passphrase',
  'invalid',
  'invalid_name',
  'log_failed',
  'no_passphrase',
  'not_found',
  'passphrase_due',
  'passphrase_required',
  'plugin_disabled',
  'prf_required',
  'too_large',
  'unavailable',
  'unknown_machine',
  'unlock_stale',
  'value_required',
  'vault_changed',
  'vault_locked',
  VaultCode.Passphrase,
  VaultCode.Proof,
  VaultCode.Session,
  'version',
  'wait',
  'weak_export_passphrase',
  'weak_passphrase',
  'webauthn_origin',
  'wrong_passphrase',
] as const;
