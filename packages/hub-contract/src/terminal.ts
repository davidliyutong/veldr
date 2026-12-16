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

/** Binary frame kinds, as herdr-core numbers them. */
export const FrameKind = {
  /** Output to the client, input from it. */
  Data: 0,
  /** To the client: cols u16 LE, rows u16 LE of an observed terminal. */
  Resize: 3,
  /** From the client: its terminal's own answers to the program. */
  Automatic: 6,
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
