// Declarative public /ws events and error codes for the machines feature.

export const WS_EVENTS = [
  { type: 'reconnect', direction: 'in', owner: 'backend' },
  { type: 'retry', direction: 'in', owner: 'backend' },
  { type: 'stop', direction: 'in', owner: 'backend' },
  { type: 'machines', direction: 'out', owner: 'backend' },
  { type: 'machine', direction: 'out', owner: 'backend' },
  { type: 'agent', direction: 'out', owner: 'backend' },
] as const;

export const ERROR_CODES = [
  'conflict',
  'failed',
  'forbidden',
  'host_key_mismatch',
  'invalid',
  'invalid_target',
  'login_gone',
  'not_found',
  'not_ssh',
  'save',
  'ssh_login_unsupported',
  'unavailable',
  'upgrade_required',
] as const;
