// Declarative public API error codes and /ws events of the whiteboard feature.
import { z } from '../../backend/plugin-api/schema.ts';
import { LiveRequestType } from './shared/contract.ts';

export const boardId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
export const openBoard = z.object({
  t: z.literal(LiveRequestType.Open),
  board: boardId,
  window: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
});
export const unavailable = z.strictObject({
  t: z.literal('unavailable'),
  board: boardId,
  code: z.string(),
  transient: z.boolean(),
});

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
