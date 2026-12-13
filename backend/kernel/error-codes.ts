// Declarative error codes emitted by the hub kernel, hublink transport,
// machine agent side, and shared helpers (outside feature protocol.ts modules).
// Evaluated directly by `scripts/hub-api.ts` to build `spec/hub-api/snapshot.json`
// without brittle source-text regex scanning.

export const HUBLINK_PROTOCOL_ERROR_CODES = [
  'api_mismatch',
  'bad_hello',
  'bad_request',
  'cancelled',
  'conflict',
  'device_class_denied',
  'device_revoked',
  'device_unknown',
  'forbidden',
  'handshake_failed',
  'host_not_allowed',
  'hub_not_running',
  'internal',
  'invalid',
  'not_configured',
  'not_found',
  'origin_not_allowed',
  'pair_requests_disabled',
  'pairing_code_disabled',
  'pairing_code_expired',
  'pairing_code_not_claimed',
  'pairing_code_required',
  'proto_mismatch',
  'rate_limited',
  'unauthenticated',
  'unavailable',
  'unknown_user',
  'upstream_error',
  'upstream_rejected',
  'upstream_unreachable',
  'user_disabled',
] as const;

export const ACCESS_ERROR_CODES = [
  'already_exists',
  'conflict',
  'database_read_only',
  'device_class_mismatch',
  'invalid',
  'limit_exceeded',
  'not_found',
  'pair_requests_full',
  'pairing_code_attempts',
  'pairing_code_expired',
  'pairing_code_invalid',
  'pairing_code_not_claimed',
  'pairing_codes_full',
  'pairing_rejected',
  'remote_not_published',
  'unknown_user',
  'user_disabled',
] as const;

export const DEVICES_ERROR_CODES = [
  'database_read_only',
  'device_class_denied',
  'invalid',
  'limit_exceeded',
  'not_found',
  'push_key_mismatch',
  'push_unavailable',
] as const;

export const DIAGNOSTICS_ERROR_CODES = ['device_class_denied', 'logs_failed', 'machine_offline', 'not_found', 'unsupported'] as const;

export const CONFIG_ERROR_CODES = ['file', 'gesture', 'invalid', 'locked', 'parse', 'scope', 'unknown'] as const;

export const KERNEL_CORE_ERROR_CODES = [
  'device_class_denied',
  'forbidden',
  'invalid_result',
  'not_found',
  'offline',
  'plugin_disabled',
  'too_large',
  'transport',
  'unknown',
  'upgrade_required',
] as const;

export const KERNEL_MACHINES_ERROR_CODES = [
  'cancelled',
  'denied',
  'failed',
  'host_key',
  'invalid',
  'invalid_target',
  'label_taken',
  'local',
  'machine_exists',
  'machines_changed',
  'timeout',
  'too_large',
] as const;

export const MACHINE_SIDE_ERROR_CODES = [
  'bad_digest',
  'bad_params',
  'busy',
  'cancelled',
  'conflict',
  'denied',
  'exists',
  'failed',
  'incomplete',
  'no_space',
  'no_terminal_core',
  'not_found',
  'not_helper',
  'not_installed',
  'offset_mismatch',
  'read_only_fs',
  'refused',
  'start_failed',
  'timeout',
  'too_large',
  'unavailable',
  'unknown_plugin',
  'upload_mismatch',
] as const;

export const SHARED_ERROR_CODES = [
  'bad_request',
  'bad_url',
  'busy',
  'cancelled',
  'failed',
  'io',
  'redirect_refused',
  'too_large',
  'url_refused',
] as const;

export const KERNEL_ERROR_CODES = [
  ...HUBLINK_PROTOCOL_ERROR_CODES,
  ...ACCESS_ERROR_CODES,
  ...DEVICES_ERROR_CODES,
  ...DIAGNOSTICS_ERROR_CODES,
  ...CONFIG_ERROR_CODES,
  ...KERNEL_CORE_ERROR_CODES,
  ...KERNEL_MACHINES_ERROR_CODES,
  ...MACHINE_SIDE_ERROR_CODES,
  ...SHARED_ERROR_CODES,
] as const;
