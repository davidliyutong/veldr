// The terminal protocol of clients that draw terminals themselves
// (/api/v1/term, docs/features/22-terminal-protocol.md; the web UI's
// side is packages/terminal/src/protocol.ts): calls and events as JSON text
// messages with a type t, terminal bytes as binary frames
// [stream u32 LE][kind u8][payload].
import { FrameKind, type Display } from '../../../backend/shared/contracts/terminal.ts';

/** Methods every client may call. */
export const METHODS: ReadonlySet<string> = new Set([
  'terminal.list',
  'terminal.get',
  'terminal.read',
  'doc.get',
  'templates.list',
  'terminal.run',
  'terminal.kill',
  'terminal.rm',
  'terminal.keep',
  'terminal.label',
  'terminal.interrupt',
  'doc.set',
]);

/** What a machine's backend is doing. */
export type BackendState = 'starting' | 'ready' | 'error';

/** Why a backend is not ready (backend {state: error, code}); also the
 * errors of the terminal core's routes. */
export const Code = {
  Offline: 'machine_offline',
  NotBundled: 'not_bundled',
  Install: 'install_failed',
  Start: 'start_failed',
  Connect: 'connect_failed',
  Lost: 'disconnected',
  Stopped: 'stopped',
  /** No terminal core runs on the machine, and none is started for the
   * clients that follow it: told only to a passive subscription (sub with
   * passive), with a snapshot of no terminals. */
  NoCore: 'no_core',
} as const;

/** Client-call failure codes returned on `/api/v1/term` besides `Code`. */
export const ClientCode = {
  Busy: 'busy',
  NotFound: 'not_found',
  Refused: 'refused',
  Unavailable: 'unavailable',
  Usage: 'usage',
} as const;

/** Public inbound message types (`t`) accepted on `/api/v1/term`. */
export const INBOUND_TYPES = ['ack', 'attach', 'call', 'detach', 'facts', 'focus', 'opens', 'ping', 'resize', 'sub', 'unsub'] as const;

/** Public outbound message types (`t`) emitted on `/api/v1/term`. */
export const OUTBOUND_TYPES = ['attached', 'backend', 'closed', 'event', 'open', 'pong', 'res', 'snapshot'] as const;

/** Every error code emitted on `/api/v1/term`. */
export const TERM_ERROR_CODES = [...Object.values(Code), ...Object.values(ClientCode)] as const;

/** A text message from a client: absent members and nulls are empty (0,
 * "", false). */
export interface Inbound {
  t: string;
  rid: number;
  m: string;
  s: number;
  method: string;
  /** The call's parameters as sent; undefined when absent (null when the
   * client sent null). */
  params: unknown;
  terminal: string;
  cols: number;
  rows: number;
  history: number;
  observe: boolean;
  /** null when absent or null. */
  display: Display | null;
  focused: boolean;
  n: number;
  /** sub: follow the machine only while a terminal core runs, starting
   * none (a client that only reads, the phone's home list). */
  passive: boolean;
}

/** Public JSON fields parsed on inbound `/api/v1/term` messages (checked exhaustively against `Inbound`). */
export const INBOUND_FIELDS = [
  'cols',
  'display',
  'focused',
  'history',
  'm',
  'method',
  'n',
  'observe',
  'params',
  'passive',
  'rid',
  'rows',
  's',
  't',
  'terminal',
] as const satisfies readonly (keyof Inbound)[];

// Compile-time guard: fails if a field is added to `Inbound` without updating `INBOUND_FIELDS`.
const _assertAllInboundFieldsDeclared: Exclude<keyof Inbound, (typeof INBOUND_FIELDS)[number]> extends never ? true : never = true;
void _assertAllInboundFieldsDeclared;

const isInt = (v: unknown): v is number => Number.isSafeInteger(v);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A display's facts as the hub passes them on: the colors that are
 * strings and a cell size that has members, nothing else (hc.Display). A
 * member of another type makes the whole message invalid (undefined). */
function display(v: unknown): Display | null | undefined {
  if (v === null || v === undefined) return null;
  if (!isObject(v)) return undefined;
  const d: Display = {};
  for (const k of ['fg', 'bg', 'cursor'] as const) {
    const c = v[k];
    if (c === undefined || c === null) continue;
    if (typeof c !== 'string') return undefined;
    d[k] = c;
  }
  const cell = v.cell;
  if (cell !== undefined && cell !== null) {
    if (!Array.isArray(cell) || !cell.every(isInt)) return undefined;
    if (cell.length) d.cell = [...cell];
  }
  return d;
}

/** Reads a text message; null for one that is not JSON or whose members
 * have the wrong types, which is ignored as a whole. */
export function parseInbound(text: string): Inbound | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (v !== null && !isObject(v)) return null;
  const o: Record<string, unknown> = v ?? {};
  const str = (k: string): string | undefined => {
    const x = o[k];
    return x === undefined || x === null ? '' : typeof x === 'string' ? x : undefined;
  };
  const int = (k: string, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER): number | undefined => {
    const x = o[k];
    return x === undefined || x === null ? 0 : isInt(x) && x >= min && x <= max ? x : undefined;
  };
  const bool = (k: string): boolean | undefined => {
    const x = o[k];
    return x === undefined || x === null ? false : typeof x === 'boolean' ? x : undefined;
  };
  const m: Partial<Inbound> = {
    t: str('t'),
    rid: int('rid'),
    m: str('m'),
    s: int('s', 0, 0xffff_ffff),
    method: str('method'),
    params: o.params,
    terminal: str('terminal'),
    cols: int('cols'),
    rows: int('rows'),
    history: int('history'),
    observe: bool('observe'),
    display: display(o.display),
    focused: bool('focused'),
    n: int('n'),
    passive: bool('passive'),
  };
  for (const [k, x] of Object.entries(m)) if (x === undefined && k !== 'params') return null;
  return m as Inbound;
}

export const term = {
  path: '/api/v1/term',
  inboundTypes: [...INBOUND_TYPES].sort(),
  outboundTypes: [...OUTBOUND_TYPES].sort(),
  inboundFields: [...INBOUND_FIELDS].sort(),
  methods: [...METHODS].sort(),
  binaryFrameKinds: Object.fromEntries(Object.entries(FrameKind).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  errorCodes: [...new Set(TERM_ERROR_CODES)].sort(),
} as const;
