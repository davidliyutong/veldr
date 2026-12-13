// Declarative public /ws events and error codes for the terminals feature.

export const WS_EVENTS = [{ type: 'theme', direction: 'in', owner: 'backend' }] as const;

export const ERROR_CODES = [
  'machine_offline',
  'not_found',
  'spawn_failed',
  'terminals_unavailable',
  'transport',
  'unknown_action',
  'unknown_machine',
  'upgrade_required',
] as const;
