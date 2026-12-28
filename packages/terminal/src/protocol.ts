// The hub's terminal protocol (/api/v1/term): JSON text messages with a "t"
// field and binary frames [stream u32 LE][kind u8][payload].
import {
  isTerminalAddress,
  validOpenPath,
  openFile,
  MAX_OPEN_FILES,
  type OpenFile,
  type OpenRequest,
} from '@workspace/hub-contract/terminal';
export { MAX_OPEN_FILES, type OpenFile };
import { ApiError } from '@workspace/client-core/apiError';

export {
  isTerminalSync,
  parseDisplay,
  type TerminalSync,
  type Display,
  isSyncKind,
  type TerminalCursor,
  FrameKind,
  snapshotPayload,
  deltaPayload,
  encodeFrame,
  creditFrame,
  decodeFrame,
  frameGrid,
  type Frame,
} from '@workspace/hub-contract/terminal';

/** A failed call: the hub's error kind (not_found, refused,
 * unavailable, ...), which is its code as errorText reads it. */
export class TermError extends ApiError {
  readonly kind: string;

  constructor(kind: string, message = '') {
    super(kind, message || kind);
    this.kind = kind;
    this.name = 'TermError';
  }
}

export type BackendPhase = 'starting' | 'ready' | 'error';

/** What a machine's terminal backend is doing, with the code and optional detail of an error. */
export interface BackendState {
  phase: BackendPhase;
  code: string;
  detail?: string;
  version: string;
}

/** A terminal as the hub reports it, with every field it sent. */
export type TerminalRecord = Record<string, unknown> & { address: string };

/** Reasons a terminal finished because its terminal core or host ended rather
 * than its own program exiting. */
export const CORE_ENDED: ReadonlySet<string> = new Set(['stopped_by_restart', 'holder_lost', 'server_stop', 'host_shutdown']);

// A replacement shell can reuse a pid, particularly after reboot.
export function programStart(t: TerminalRecord | undefined): number | undefined {
  const at = t?.created_ms;
  return typeof at === 'number' && Number.isSafeInteger(at) && at > 0 ? at : undefined;
}

/** What a live terminal runs. */
export interface RunningProgram {
  pid: number;
  started?: number;
  foreground?: number;
}

export function runningProgram(r: TerminalRecord | undefined): RunningProgram | undefined {
  if (!r || !isLive(r) || typeof r.pid !== 'number') return undefined;
  const fg = (r.foreground as { pid?: unknown } | null | undefined)?.pid;
  return { pid: r.pid, started: programStart(r), foreground: typeof fg === 'number' ? fg : undefined };
}

export function isLive(t: TerminalRecord): boolean {
  return t.state === 'live';
}

/** What the program says it is doing (OSC 7501), undefined if it never said. */
export function statusOf(t: TerminalRecord): string | undefined {
  const s = t.status as { state?: unknown } | null | undefined;
  return typeof s?.state === 'string' ? s.state : undefined;
}

/** The directory of a terminal: its foreground program's, else the one it was started in. */
export function directoryOf(t: TerminalRecord): string | undefined {
  const fg = t.foreground as { cwd?: unknown } | null | undefined;
  const cwd = typeof fg?.cwd === 'string' && fg.cwd ? fg.cwd : t.cwd;
  return typeof cwd === 'string' && cwd ? cwd : undefined;
}

/** What to call the terminal in a list: its name, its title, the program in it, or its address. */
export function displayName(t: TerminalRecord): string {
  const text = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  const fg = t.foreground as { name?: unknown } | null | undefined;
  const argv = Array.isArray(t.argv) ? (t.argv as unknown[]) : [];
  const first = text(argv[0]);
  return text(t.name) ?? text(t.title) ?? text(fg?.name) ?? first?.split('/').pop() ?? t.address;
}

/** The hub's `open` message: the machine, the terminal whose command asked
 * and its files; null for a message of another form. */
export function parseOpen(msg: Record<string, unknown>): (OpenRequest & { m: string }) | null {
  const { m, terminal, files } = msg;
  if (msg.t !== 'open' || typeof m !== 'string' || !m || !isTerminalAddress(terminal)) return null;
  if (!Array.isArray(files) || files.length === 0 || files.length > MAX_OPEN_FILES) return null;
  const out: OpenFile[] = [];
  for (const f of files as unknown[]) {
    if (!f || typeof f !== 'object') return null;
    const o = f as Record<string, unknown>;
    if (!validOpenPath(o.path)) return null;
    out.push(openFile(o.path, o.dir === true, o.line, o.col));
  }
  return { m, terminal, files: out };
}
