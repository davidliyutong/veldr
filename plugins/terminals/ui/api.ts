// The terminal history plugin's hub routes (plugins/terminals),
// all of a machine: the snapshots of its terminals' output it keeps, one
// generation's bytes, and their removal. What the machine answers is
// checked before use: entries with a terminal's address and numbers, bytes
// within the size of one generation.
import { HistoryLimits, type Generation, type HistoryEntry, type HistoryList, type HistorySnapshot } from '../shared/contract.ts';
export type { Generation, HistoryEntry, HistoryList, HistorySnapshot } from '../shared/contract.ts';
import { boundedBytes } from '@host/responseBody';
import { isAddress } from '@host/layout';
import { answer, ApiError, request, failureOf, jsonBody, makeErrorText } from '@host/http';

/** A failure with the hub's or the machine's code (bad_request, busy,
 * not_found, offline, bad_reply, transport; too_large and mismatch from
 * the page's own checks). */
export class HistoryError extends ApiError {}

export const HISTORY_MAX_BYTES = HistoryLimits.maxBytes;

/** The most entries taken from a list (a machine keeps at most 128). */
const MAX_ENTRIES = 1024;

const base = (m: string) => `/api/m/${encodeURIComponent(m)}/p/terminals/history`;
const fail = failureOf((code, message) => new HistoryError(code, message));

const send = (url: string, init?: RequestInit) => request(url, { cache: 'no-store', ...init }, HistoryError);

const count = (v: unknown): number | undefined => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined);

function snapshotOf(v: unknown): HistorySnapshot | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  const pid = count(o.pid);
  const at = count(o.at);
  if (pid === undefined || at === undefined) return undefined;
  return { pid, at, lines: count(o.lines) ?? 0, bytes: count(o.bytes) ?? 0, cols: count(o.cols) ?? 0, rows: count(o.rows) ?? 0 };
}

/** A list as the machine answered it, without the entries that are not
 * a terminal's with numbers. */
export function parseList(v: unknown): HistoryList {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  const terminals: HistoryEntry[] = [];
  for (const e of Array.isArray(o.terminals) ? o.terminals.slice(0, MAX_ENTRIES) : []) {
    const terminal = (e as Record<string, unknown> | null)?.terminal;
    const own = snapshotOf(e);
    if (!isAddress(terminal) || !own) continue;
    const previous = snapshotOf((e as Record<string, unknown>).previous);
    const restored = (e as Record<string, unknown>).restored === true ? { restored: true } : {};
    terminals.push(previous ? { terminal, ...own, ...restored, previous } : { terminal, ...own, ...restored });
  }
  return { terminals, restoreScreen: o.restoreScreen === true };
}

/** The snapshots machine m keeps. */
export async function listHistory(m: string, signal?: AbortSignal): Promise<HistoryList> {
  return parseList(await answer<unknown>(await send(base(m), signal ? { signal } : undefined), fail));
}

/** One generation's bytes, with the program and the time it is of, and the
 * grid they were painted at (0 when the machine did not say). */
export interface HistoryBytes {
  bytes: Uint8Array;
  pid: number;
  at: number;
  cols: number;
  rows: number;
}

/** The bytes of one generation of terminal's snapshot on machine m: the
 * terminal's first paint as the terminal core sent it, without titles. At
 * most HISTORY_MAX_BYTES. */
export async function readHistory(m: string, terminal: string, generation: Generation, signal?: AbortSignal): Promise<HistoryBytes> {
  const r = await send(
    `${base(m)}/read?terminal=${encodeURIComponent(terminal)}&generation=${generation}`,
    signal ? { signal } : undefined,
  );
  if (!r.ok) throw fail(r, await jsonBody(r));
  const bytes = await boundedBytes(r, HISTORY_MAX_BYTES, signal);
  if (!bytes) throw new HistoryError('too_large', `more than ${HISTORY_MAX_BYTES} bytes`);
  const header = (name: string) => count(Number(r.headers.get(name) ?? NaN)) ?? 0;
  return {
    bytes,
    pid: Number(r.headers.get('X-History-Pid')),
    at: Number(r.headers.get('X-History-At')),
    cols: header('X-History-Cols'),
    rows: header('X-History-Rows'),
  };
}

/** Moves the newest snapshot of terminal `from` on machine m, one the
 * page replaced by terminal `to`, to `to` as its previous generation (the
 * machine keeps one of `to` taken later, and removes `from`'s): whether
 * one was moved. */
export async function adoptHistory(m: string, from: string, to: string, signal?: AbortSignal): Promise<boolean> {
  const q = new URLSearchParams({ from, to });
  const j = await answer<{ adopted?: unknown }>(
    await send(`${base(m)}/adopt?${q}`, signal ? { method: 'POST', signal } : { method: 'POST' }),
    fail,
  );
  return j?.adopted === true;
}

/** Removes snapshots machine m keeps (every terminal, or one terminal when given);
 * how many terminals had any. */
export async function clearHistory(m: string, terminal?: string): Promise<number> {
  const url = terminal ? `${base(m)}?terminal=${encodeURIComponent(terminal)}` : base(m);
  const j = await answer<{ removed?: unknown }>(await send(url, { method: 'DELETE' }), fail);
  return count(j?.removed) ?? 0;
}

/** A failure as the user reads it. */
export const historyErrorText = makeErrorText(HistoryError, 'history.error');
