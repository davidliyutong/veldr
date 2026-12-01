// Opening files from a terminal (docs/features/49-terminal-command.md):
// `<slug> open PATH` (or `<slug> PATH`), run in a terminal of the
// instance's terminal core, asks the node over <run>/open.sock (OPEN_SOCK)
// to show the files in the window that shows that terminal; the node asks
// its hubs over streams of op term.open (Op.TermOpen), and the hub tells
// that window's terminal channel (/api/v1/term, `open`). The request names
// its terminal from the caller's environment (HC_TERMINAL_ID): a hint for
// where to show the files, which grants nothing, since every process of
// the user may write to any of the core's terminals anyway; the window
// reads the files with its own access.

/** The node's socket for the command, in the namespace's runtime
 * directory: the directory of HC_TERMINAL_SOCKET, the core's socket, in
 * the terminals of the instance's core. */
export const OPEN_SOCK = 'open.sock';

/** The most files one request opens. */
export const MAX_OPEN_FILES = 16;
/** The longest path, in bytes (Linux's PATH_MAX). */
export const MAX_OPEN_PATH = 4096;
/** The largest line or column. */
export const MAX_OPEN_POSITION = 10_000_000;
/** The longest request line on the socket. */
export const MAX_OPEN_LINE = 96 << 10;

/** Actions of a term.open stream (Header.action). */
export const OpenAction = {
  /** How long ago a client of the hub typed into the terminal (Reply.open):
   * of several hubs, the node asks the one whose client typed last. */
  Probe: 'probe',
  /** Shows the files in the window of the client that typed last. */
  Open: 'open',
} as const;

/** Why opening failed (OpenResponse.code, Reply.code). */
export const OpenCode = {
  /** The request is malformed. */
  BadRequest: 'bad_request',
  /** No hub is connected to the node. */
  NoHub: 'no_hub',
  /** No window of a hub shows the terminal and may open the files. */
  NoWindow: 'no_window',
  /** Too many requests: the node or the hub limits their rate. */
  Busy: 'busy',
  /** The hub is of an earlier release, which opens no files. */
  Unsupported: 'unsupported',
} as const;

/** One file or folder to show, and where in a file. */
export interface OpenFile {
  /** Absolute and normalized, as the command resolved it against its
   * working directory. */
  path: string;
  /** A folder, which the file explorer reveals. */
  dir?: boolean;
  /** 1-based; col only with line. */
  line?: number;
  col?: number;
}

/** What the command asks of the node, and the node of a hub (Header.params). */
export interface OpenRequest {
  /** The terminal the command runs in (HC_TERMINAL_ID): its address. */
  terminal: string;
  files: OpenFile[];
}

/** The node's answer on open.sock. */
export interface OpenResponse {
  ok: boolean;
  code?: string;
  error?: string;
}

/** What a hub says of a probe (Reply.open): how many milliseconds ago a
 * client typed into the terminal last, absent when none did. */
export interface OpenProbe {
  typed_ms?: number;
}

// A terminal core's addresses of its own terminals (web/src/term/layout.ts
// isAddress): letters, digits, "_" and "-", at most 64, starting with a
// letter or digit; never another machine's ("box/t7").
const ADDRESS = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Whether s is a terminal's address as the core names its own. */
export const validTerminal = (s: unknown): s is string => typeof s === 'string' && ADDRESS.test(s);

// Control characters, which no shown path needs and a terminal-borne
// request could use to disguise one.
const CONTROL = /[\x00-\x1f\x7f]/;

/** Whether p is a path a request may name: absolute, normalized (no ".",
 * "..", "//" or trailing "/" but the root's), without control characters,
 * at most MAX_OPEN_PATH bytes. */
export function validOpenPath(p: unknown): p is string {
  if (typeof p !== 'string' || !p.startsWith('/') || CONTROL.test(p)) return false;
  if (Buffer.byteLength(p) > MAX_OPEN_PATH) return false;
  if (p === '/') return true;
  if (p.endsWith('/')) return false;
  return p
    .slice(1)
    .split('/')
    .every((s) => s !== '' && s !== '.' && s !== '..');
}

const position = (v: unknown): boolean =>
  v === undefined || (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX_OPEN_POSITION);

/** Whether v is a well-formed OpenRequest: a terminal's address and one
 * to MAX_OPEN_FILES files of valid paths (a column only with a line, no
 * place in a folder), nothing else. */
export function validOpenRequest(v: unknown): v is OpenRequest {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  if (Object.keys(r).some((k) => k !== 'terminal' && k !== 'files')) return false;
  if (!validTerminal(r.terminal)) return false;
  if (!Array.isArray(r.files) || r.files.length === 0 || r.files.length > MAX_OPEN_FILES) return false;
  return r.files.every((f: unknown) => {
    if (!f || typeof f !== 'object' || Array.isArray(f)) return false;
    const o = f as Record<string, unknown>;
    if (Object.keys(o).some((k) => k !== 'path' && k !== 'dir' && k !== 'line' && k !== 'col')) return false;
    if (!validOpenPath(o.path)) return false;
    if (o.dir !== undefined && typeof o.dir !== 'boolean') return false;
    if (!position(o.line) || !position(o.col)) return false;
    if (o.col !== undefined && o.line === undefined) return false;
    if (o.dir && o.line !== undefined) return false;
    return true;
  });
}

/** r with only the members a request has, in order (what is passed on). */
export function cleanOpenRequest(r: OpenRequest): OpenRequest {
  return {
    terminal: r.terminal,
    files: r.files.map((f) => ({
      path: f.path,
      ...(f.dir ? { dir: true } : {}),
      ...(f.line !== undefined ? { line: f.line } : {}),
      ...(f.col !== undefined ? { col: f.col } : {}),
    })),
  };
}
