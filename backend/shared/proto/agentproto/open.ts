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

import {
  isTerminalAddress as validTerminal,
  validOpenPath,
  openFile,
  isOpenPosition,
  MAX_OPEN_FILES,
  type OpenRequest,
} from '../../../../packages/hub-contract/src/terminal.ts';
export { validTerminal, validOpenPath, openFile, MAX_OPEN_FILES, type OpenRequest };
export { MAX_OPEN_PATH, MAX_OPEN_POSITION, type OpenFile } from '../../../../packages/hub-contract/src/terminal.ts';

/** The node's socket for the command, in the namespace's runtime
 * directory: the directory of HC_TERMINAL_SOCKET, the core's socket, in
 * the terminals of the instance's core. */
export const OPEN_SOCK = 'open.sock';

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
    if (o.line === undefined) return o.col === undefined;
    return !o.dir && isOpenPosition(o.line) && (o.col === undefined || isOpenPosition(o.col));
  });
}

/** r with only the members a request has, in order (what is passed on). */
export function cleanOpenRequest(r: OpenRequest): OpenRequest {
  return {
    terminal: r.terminal,
    files: r.files.map((f) => openFile(f.path, f.dir, f.line, f.col)),
  };
}
