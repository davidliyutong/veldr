import { z } from '../../backend/shared/vendor/zod.ts';
import { validTerminal } from '../../backend/shared/contracts/agentproto.ts';
import { HistoryGeneration, type Generation, type HistorySnapshot } from './shared/contract.ts';
import { defineProtocol } from '../../backend/shared/contracts/protocol.ts';

/** How long each action may take: a clear and an adopt wait on the
 * machine for a capture that runs. */
export const CAPTURE_MS = 30_000;
export const LIST_MS = 15_000;
export const READ_MS = 30_000;
export const CLEAR_MS = 45_000;

export const validHistoryGeneration = (s: string): s is Generation => s === HistoryGeneration.Current || s === HistoryGeneration.Previous;
export const validHistoryAdopt = (p: { from: string; to: string }) => validTerminal(p.from) && validTerminal(p.to) && p.from !== p.to;

// Older nodes can omit empty fields. Drop unknown members at the boundary.
const zero = <T extends z.ZodType>(t: T, v: z.output<T>) => t.optional().transform((x) => x ?? v);
const count = zero(z.number(), 0);
const text = zero(z.string(), '');

/** One generation of a terminal's snapshot. */
const snapshot = { pid: count, at: count, lines: count, bytes: count, cols: count, rows: count } satisfies Record<
  keyof HistorySnapshot,
  typeof count
>;

export const captureParams = z.object({ lines: z.int(), maxTerminals: z.int(), maxTotalBytes: z.int(), days: z.int() });

export const captureResult = z.object({
  captured: count,
  skipped: count,
  failed: count,
  evicted: count,
  removed: count,
  bytes: count,
  /** Another capture of the same data directory was running. */
  busy: z.boolean().optional(),
  /** Codes of failed terminals by address. */
  errors: z.record(z.string(), z.string()).optional(),
});

export type HistoryCaptureParams = z.output<typeof captureParams>;
export type HistoryCaptureResult = z.output<typeof captureResult>;

/** One terminal's snapshots: the current generation's fields (at 0 when it
 * has only a previous one), and the previous one when there is one. */
export const entry = z.object({
  terminal: text,
  ...snapshot,
  /** The terminal core itself restored the screen of the program before. */
  restored: zero(z.boolean(), false),
  previous: z.object(snapshot).optional(),
});
export type Entry = z.output<typeof entry>;

export const listResult = z.object({ terminals: zero(z.array(entry), []), restoreScreen: zero(z.boolean(), false) });

/** One generation's bytes, base64. */
export const data = z.object({
  terminal: text,
  generation: text,
  ...snapshot,
  data: zero(z.base64(), '').transform((s) => Buffer.from(s, 'base64')),
});

export const historyProtocol = defineProtocol('terminals', {
  capture: { params: captureParams, result: captureResult, timeoutMs: CAPTURE_MS },
  list: { params: z.object({}), result: listResult, timeoutMs: LIST_MS },
  read: { params: z.object({ terminal: z.string(), generation: z.string() }), result: data, timeoutMs: READ_MS },
  /** Removes one terminal's snapshots, or all without terminal. */
  clear: {
    params: z.object({ terminal: z.string().optional() }),
    result: z.object({ removed: count }),
    timeoutMs: CLEAR_MS,
  },
  /** Terminal to, which took the place of terminal from, gets from's newest
   * generation as its previous one unless it has a later one; from's
   * snapshots go. */
  adopt: {
    params: z.object({ from: z.string(), to: z.string() }),
    result: z.object({ adopted: zero(z.boolean(), false) }),
    timeoutMs: CLEAR_MS,
  },
});

/** Public HTTP/protocol error codes emitted by the terminal history feature. */
export const ERROR_CODES = [
  'machine_offline',
  'bad_params',
  'bad_reply',
  'bad_request',
  'busy',
  'io',
  'not_found',
  'not_running',
  'timeout',
  'spawn_failed',
  'terminals_unavailable',
  'transport',
  'unknown_action',
  'unknown_machine',
  'upgrade_required',
] as const;
