// One terminal on the current machine. Paths, options and generation
// suffixes (including ".prev") are never terminal addresses.
export const TERMINAL_ADDRESS = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export const isTerminalAddress = (value: unknown): value is string => typeof value === 'string' && TERMINAL_ADDRESS.test(value);

/** The most files one request opens. */
export const MAX_OPEN_FILES = 16;
/** The longest path, in bytes (Linux's PATH_MAX). */
export const MAX_OPEN_PATH = 4096;
/** The largest line or column. */
export const MAX_OPEN_POSITION = 10_000_000;

// Directories have no cursor. A column only applies to a specific line.
export type OpenFile = { path: string } & ({ dir?: boolean; line?: never; col?: never } | { dir?: false; line: number; col?: number });

export interface OpenRequest {
  terminal: string;
  files: OpenFile[];
}

export const isOpenPosition = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX_OPEN_POSITION;

// The CLI and the page omit invalid cursor hints. The node checks the
// full request before forwarding any of its fields.
export function openFile(path: string, dir?: boolean, line?: unknown, col?: unknown): OpenFile {
  if (dir) return { path, dir: true };
  if (!isOpenPosition(line)) return { path };
  return isOpenPosition(col) ? { path, line, col } : { path, line };
}

// Control characters, which no shown path needs and a terminal-borne
// request could use to disguise one.
const CONTROL = /[\x00-\x1f\x7f]/;

/** Whether p is a path a request may name: absolute, normalized (no ".",
 * "..", "//" or trailing "/" but the root's), without control characters,
 * at most MAX_OPEN_PATH bytes. */
export function validOpenPath(p: unknown): p is string {
  if (typeof p !== 'string' || !p.startsWith('/') || CONTROL.test(p)) return false;
  if (p.length > MAX_OPEN_PATH || new TextEncoder().encode(p).length > MAX_OPEN_PATH) return false;
  if (p === '/') return true;
  if (p.endsWith('/')) return false;
  return p
    .slice(1)
    .split('/')
    .every((s) => s !== '' && s !== '.' && s !== '..');
}

/** What a viewer tells the terminal core about itself: the colors (as
 * `#rrggbb`) and cell size (pixels) the core answers programs' queries
 * with (OSC 10/11, `CSI ? 996 n`, size reports). The core answers those
 * itself and keeps them from the viewer, so without them programs see its
 * defaults (a dark background). */
export interface Display {
  fg?: string;
  bg?: string;
  cursor?: string;
  cell?: [number, number];
}

/** A display's facts as the hub passes them on: the colors that are
 * strings and a cell size with two dimensions, nothing else (hc.Display). A
 * member of another type makes the whole message invalid (undefined). */
export function parseDisplay(v: unknown): Display | null | undefined {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'object' || Array.isArray(v)) return undefined;
  const fields = v as Record<string, unknown>;
  const d: Display = {};
  for (const k of ['fg', 'bg', 'cursor'] as const) {
    const c = fields[k];
    if (c === undefined || c === null) continue;
    if (typeof c !== 'string') return undefined;
    d[k] = c;
  }
  const cell = fields.cell;
  if (cell !== undefined && cell !== null) {
    if (!Array.isArray(cell) || !cell.every(Number.isSafeInteger) || (cell.length !== 0 && cell.length !== 2)) return undefined;
    if (cell.length) d.cell = [cell[0], cell[1]];
  }
  return d;
}

/** Binary frame kinds, as herdr-core numbers them. */
export const FrameKind = {
  /** Output to the client, input from it. */
  Data: 0,
  /** From the client: bytes drawn, u32 LE. */
  Credit: 1,
  /** To the client: cols u16 LE, rows u16 LE of an observed terminal. */
  Resize: 3,
  /** From the client: its terminal's own answers to the program. */
  Automatic: 6,
  /** From a snapshot-capable core. Credit covers the whole payload. */
  Snapshot: 7,
  Output: 8,
  Grid: 9,
  Synced: 10,
} as const;

export interface Frame {
  stream: number;
  kind: number;
  payload: Uint8Array;
}

// One allocation per message, including its five-byte little-endian header.
function header(stream: number, kind: number, size: number) {
  const out = new Uint8Array(5 + size);
  new DataView(out.buffer).setUint32(0, stream, true);
  out[4] = kind;
  return out;
}

export function encodeFrame(stream: number, kind: number, payload: Uint8Array) {
  const out = header(stream, kind, payload.length);
  out.set(payload, 5);
  return out;
}

export function creditFrame(stream: number, bytes: number) {
  const out = header(stream, FrameKind.Credit, 4);
  new DataView(out.buffer).setUint32(5, bytes, true);
  return out;
}

export function frameCredit(frame: Frame): number {
  if (frame.kind !== FrameKind.Credit || frame.payload.length !== 4) return 0;
  return new DataView(frame.payload.buffer, frame.payload.byteOffset, 4).getUint32(0, true);
}

export function resizeFrame(stream: number, cols: number, rows: number) {
  const out = header(stream, FrameKind.Resize, 4);
  const view = new DataView(out.buffer);
  view.setUint16(5, cols, true);
  view.setUint16(7, rows, true);
  return out;
}

/** Decodes a binary message; null when it is shorter than a frame's head. */
export function decodeFrame(data: ArrayBuffer | Uint8Array): Frame | null {
  const bytes = ArrayBuffer.isView(data) ? data : new Uint8Array(data);
  if (bytes.length < 5) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { stream: view.getUint32(0, true), kind: bytes[4]!, payload: bytes.subarray(5) };
}

/** The grid of a resize frame. */
export function frameGrid(frame: Frame): { cols: number; rows: number } | null {
  if (frame.kind !== FrameKind.Resize || frame.payload.length !== 4) return null;
  const view = new DataView(frame.payload.buffer, frame.payload.byteOffset, 4);
  return { cols: view.getUint16(0, true), rows: view.getUint16(2, true) };
}

/** The epoch is private to a single live terminal replica. JSON carries
 * unsigned 64-bit positions as decimal strings. */
export interface TerminalCursor {
  epoch: string;
  seq: string;
}

export function isTerminalCursor(value: unknown): value is TerminalCursor {
  if (!value || typeof value !== 'object') return false;
  const { epoch, seq } = value as Partial<TerminalCursor>;
  return (
    typeof epoch === 'string' &&
    epoch.length > 0 &&
    epoch.length <= 64 &&
    typeof seq === 'string' &&
    /^(0|[1-9][0-9]{0,19})$/.test(seq) &&
    BigInt(seq) <= 0xffff_ffff_ffff_ffffn
  );
}

export type TerminalSync = true | TerminalCursor;

export function isTerminalSync(value: unknown): value is TerminalSync {
  return value === true || isTerminalCursor(value);
}

export type SyncKind = typeof FrameKind.Snapshot | typeof FrameKind.Output | typeof FrameKind.Grid | typeof FrameKind.Synced;

export function isSyncKind(kind: number): kind is SyncKind {
  return kind === FrameKind.Snapshot || kind === FrameKind.Output || kind === FrameKind.Grid || kind === FrameKind.Synced;
}

export const SNAPSHOT_LIMIT = 16 << 20;
export const SNAPSHOT_HEADER = 20;
export const CURSOR_BYTES = 8;
export const GRID_BYTES = 12;

/** Bound allocations before creating a PTY or resizing either screen. */
export function validGrid(cols: number, rows: number): boolean {
  return (
    Number.isInteger(cols) && Number.isInteger(rows) && cols > 0 && rows > 0 && cols <= 4096 && rows <= 4096 && cols * rows <= 1_000_000
  );
}

/** Each delta ends at the holder's cursor (big endian). A resize consumes
 * one position. The outer hc and client headers remain little endian. */
export function deltaPayload(seq: bigint, data?: Uint8Array | { cols: number; rows: number }): Uint8Array {
  const out = new Uint8Array(data === undefined ? CURSOR_BYTES : ArrayBuffer.isView(data) ? CURSOR_BYTES + data.length : GRID_BYTES);
  const view = new DataView(out.buffer);
  view.setBigUint64(0, seq);
  if (ArrayBuffer.isView(data)) out.set(data, CURSOR_BYTES);
  else if (data) {
    view.setUint16(8, data.cols);
    view.setUint16(10, data.rows);
  }
  return out;
}

export function snapshotPayload(seq: bigint, snapshot: { bytes: Uint8Array; ready: number }, offset: number, n: number) {
  const out = new Uint8Array(SNAPSHOT_HEADER + n);
  const view = new DataView(out.buffer);
  view.setBigUint64(0, seq);
  view.setUint32(8, snapshot.bytes.length);
  view.setUint32(12, offset);
  view.setUint32(16, snapshot.ready);
  out.set(snapshot.bytes.subarray(offset, offset + n), SNAPSHOT_HEADER);
  return out;
}

/** A holder checkpoint and a viewer checkpoint share framing. Only the
 * viewer needs a READY offset to display the screen before older history. */
export class Checkpoint {
  readonly seq: bigint;
  readonly bytes: Uint8Array;
  readonly ready: number;
  private received = 0;

  constructor(first: Uint8Array, viewer: boolean) {
    const view = new DataView(first.buffer, first.byteOffset, first.length);
    this.seq = view.getBigUint64(0);
    const size = view.getUint32(8);
    this.ready = viewer ? view.getUint32(16) : 0;
    if (!size || size > SNAPSHOT_LIMIT || (viewer && (!this.ready || this.ready >= size))) throw new Error('invalid checkpoint size');
    this.bytes = new Uint8Array(size);
  }

  get complete() {
    return this.received === this.bytes.length;
  }

  /** Returns true exactly once at the first renderable prefix. */
  append(frame: Uint8Array): boolean {
    const view = new DataView(frame.buffer, frame.byteOffset, frame.length);
    const header = this.ready ? SNAPSHOT_HEADER : 16;
    if (
      frame.length <= header ||
      this.seq !== view.getBigUint64(0) ||
      this.bytes.length !== view.getUint32(8) ||
      this.received !== view.getUint32(12) ||
      (this.ready && this.ready !== view.getUint32(16))
    )
      throw new Error('discontinuous terminal checkpoint');
    const start = this.received;
    this.bytes.set(frame.subarray(header), start);
    this.received += frame.length - header;
    return start < this.ready && this.received >= this.ready;
  }
}

const sessionId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** OpenCode's session identifiers in opencode.db (e.g. ses_abc123). */
export const OPENCODE_SESSION_ID = /^ses_[A-Za-z0-9_-]{4,128}$/;

export const isSessionId = (value: unknown): value is string => typeof value === 'string' && sessionId.test(value);
export const isSessionIdFor = (kind: string | undefined, value: unknown): value is string =>
  isSessionId(value) || (kind === 'opencode' && typeof value === 'string' && OPENCODE_SESSION_ID.test(value));

export type SessionRef = { kind: string; id: string };
export const SessionFrom = {
  Argv: 'argv',
  PID: 'pid',
  FD: 'fd',
  Start: 'start',
  Hook: 'hook',
  Guess: 'guess',
  Ambiguous: 'ambiguous',
  Recent: 'recent',
  User: 'user',
  Text: 'text',
} as const;

/** The sources that come from the agent's own process, which a choice of
 * the user's never overrides and which need no confirmation. */
export const EXACT_SESSION_SOURCES: ReadonlySet<string> = new Set([SessionFrom.PID, SessionFrom.FD]);

export type SessionBinding =
  | { state: 'unknown' | 'ambiguous' | 'declined' }
  | { state: 'confirmed'; ref: SessionRef; source: 'pid' | 'fd' | 'user' }
  | { state: 'suggested'; ref: SessionRef; source: 'argv' | 'start' | 'recent' | 'text' };

export function sessionBinding(kind: string | undefined, id: unknown, source: unknown, status: unknown): SessionBinding {
  if (status === 'declined' || status === 'ambiguous') return { state: status };
  if (source === 'guess') return { state: 'ambiguous' };
  if (!kind || !isSessionIdFor(kind, id)) return { state: 'unknown' };
  const ref = { kind, id };
  switch (source) {
    case 'pid':
    case 'fd':
    case 'user':
      return { state: 'confirmed', ref, source };
    case 'argv':
    case 'start':
    case 'recent':
    case 'text':
      return { state: 'suggested', ref, source };
    default:
      return { state: 'unknown' };
  }
}
