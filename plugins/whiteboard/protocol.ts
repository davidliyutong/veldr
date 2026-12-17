// Declarative public API error codes and /ws events of the whiteboard feature.
import { LiveRequestType } from './shared/contract.ts';

export const ERROR_CODES = [
  'bad_request',
  'bindings_conflict',
  'io',
  'limit_exceeded',
  'not_found',
  'not_open',
  'payload_too_large',
  'read_only',
  'timeout',
] as const;

/** A window's messages of the live board protocol (shared/contract.ts); the
 * hub answers in the whiteboard's 'plugin' event. */
export const WS_EVENTS = Object.values(LiveRequestType).map((type) => ({ type, direction: 'in' as const, owner: 'backend' as const }));
