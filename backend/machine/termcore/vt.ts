// Terminal metadata and foreground tracking. Ghostty owns all VT semantics.
import { GhosttyGrid } from './ghostty.ts';
import { readFileSync, readlinkSync } from 'node:fs';
import { basename } from 'node:path';
import type { Foreground, Status } from '#shared/proto/hc/types.ts';
import { argvOf, cwdOf, parentOf, tpgidOf } from '../sys/proc.ts';

const MAX_STATUS_RECORDS = 32;
const MAX_FIELD_LEN = 512;
const MAX_APP_LEN = 32;
const MAX_ID_LEN = 256;
const clampField = (s: string) => s.slice(0, MAX_FIELD_LEN);

const VALID_STATES: ReadonlySet<string> = new Set(['idle', 'working', 'blocked', 'done', 'error', 'clear']);
const VALID_KINDS: ReadonlySet<string> = new Set(['permission', 'question', 'auth']);
const PRINTABLE_NON_SPACE = /^[\x21-\x7e]+$/;
const STRICT_UINT = /^\d+$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f]/;
const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true });

const INTERACTIVE_SHELLS: ReadonlySet<string> = new Set([
  'sh',
  'bash',
  'zsh',
  'fish',
  'dash',
  'ksh',
  'mksh',
  'ash',
  'csh',
  'tcsh',
  'nu',
  'elvish',
  'xonsh',
]);

/** Valid OSC 7501 hierarchical sub-record id: slash-separated non-empty
 * printable ASCII segments (e.g. `startup/trust`, `build/test`). */
function validOsc7501Id(raw: string): boolean {
  if (raw.length === 0 || raw.length > MAX_ID_LEN || !PRINTABLE_NON_SPACE.test(raw)) return false;
  if (raw.startsWith('/') || raw.endsWith('/') || raw.includes('//')) return false;
  return true;
}

/** Decodes a standard base64 UTF-8 OSC 7501 text field (padding optional),
 * returning undefined on malformed base64, invalid UTF-8, or control chars. */
function decodeBase64Text(raw: string): string | undefined {
  if (raw.length === 0 || !BASE64_PATTERN.test(raw)) return undefined;
  if (raw.includes('=') && raw.length % 4 !== 0) return undefined;
  const rem = raw.length % 4;
  if (rem === 1) return undefined;
  const padded = rem === 0 ? raw : raw + '='.repeat(4 - rem);
  const bytes = Buffer.from(padded, 'base64');
  let text: string;
  try {
    text = UTF8_FATAL.decode(bytes);
  } catch {
    return undefined;
  }
  if (CONTROL_CHARS.test(text)) return undefined;
  return clampField(text);
}

/** Whether argv starts an interactive Unix shell rather than a direct
 * program or a shell command/script wrapper (`sh -c ...`, `sh script`). */
export function isInteractiveShell(argv: readonly string[] | null | undefined): boolean {
  if (!argv || argv.length === 0 || !argv[0]) return false;
  const bin = basename(argv[0]).replace(/^-+/, '').toLowerCase();
  if (!INTERACTIVE_SHELLS.has(bin)) return false;
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') return i === argv.length - 1;
    if (arg === '-o' || arg === '+o' || arg === '--rcfile' || arg === '--init-file' || arg === '-C') {
      i++;
      continue;
    }
    if (arg === '--command' || arg.startsWith('--command=')) return false;
    if (arg.startsWith('--')) continue;
    if (arg.startsWith('-') && arg.length > 1) {
      if (arg.slice(1).includes('c')) return false;
      continue;
    }
    if (arg.startsWith('+') && arg.length > 1) continue;
    return false;
  }
  return true;
}

export interface StatusSnapshot {
  status: Status | null;
  status_ms: number | null;
  records: Record<string, Status>;
  reported: boolean;
  turn: number;
}

export interface VtFeedDelta {
  titleChanged?: string;
  cwdChanged?: string;
  statusChanged?: StatusSnapshot;
}

export interface ParsedOsc7501 {
  scope: string | null;
  clear: boolean;
  status: Status | null;
}

/** Parses OSC 7 `file://<host><path>` into a decoded absolute path, or null. */
export function parseOsc7Cwd(payload: string): string | null {
  if (!payload.startsWith('file://')) return null;
  const slash = payload.indexOf('/', 'file://'.length);
  if (slash < 0) return null;
  const rawPath = payload.slice(slash);
  let decoded = rawPath;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    // keep rawPath
  }
  return decoded.startsWith('/') && !decoded.includes('\0') && decoded.length <= 4096 ? decoded : null;
}

/** Parses an OSC 7501 Program Status Protocol payload
 * (`state=working:app=codex`, `state=blocked:app=codex:kind=permission:id=startup/trust`,
 * `state=clear`, etc.). Rejects unrecognized states or malformed sub-record ids. */
export function parseOsc7501(raw: string): ParsedOsc7501 | null {
  if (raw === '') return null;

  const kv: Record<string, string> = Object.create(null);
  let hasId = false;
  for (const part of raw.split(':')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq);
    const v = part.slice(eq + 1);
    if (k === 'id') hasId = true;
    kv[k] = v;
  }

  const state = kv.state;
  if (state === undefined || !VALID_STATES.has(state)) return null;

  let scope: string | null = null;
  if (hasId) {
    const id = kv.id ?? '';
    if (!validOsc7501Id(id)) return null;
    scope = id;
  }

  if (state === 'clear') return { scope, clear: true, status: null };

  const status: Status = { state };

  const app = kv.app;
  if (app !== undefined && app.length > 0 && app.length <= MAX_APP_LEN && PRINTABLE_NON_SPACE.test(app)) {
    status.app = app;
  }

  const kind = kv.kind;
  if (state === 'blocked' && kind !== undefined && VALID_KINDS.has(kind)) {
    status.kind = kind;
  }

  const rawProg = kv.progress;
  if ((state === 'working' || state === 'blocked') && rawProg !== undefined && STRICT_UINT.test(rawProg)) {
    const n = Number(rawProg);
    if (Number.isInteger(n) && n >= 0 && n <= 100) status.progress = n;
  }

  const title = kv.title !== undefined ? decodeBase64Text(kv.title) : undefined;
  if (title !== undefined) status.title = title;

  const msg = kv.msg !== undefined ? decodeBase64Text(kv.msg) : undefined;
  if (msg !== undefined) status.msg = msg;

  return { scope, clear: false, status };
}

export class VtTracker {
  title: string;
  cwd: string;
  cwdReported = false;
  private grid?: GhosttyGrid | ReturnType<GhosttyGrid['finalText']>;
  cols: number;
  rows: number;
  private _status: Status | null = null;
  private _statusMs: number | null = null;
  private _records: Record<string, Status> = {};
  private _reported = false;
  private _turn = 0;

  constructor(cols: number, rows: number, initial: { title?: string; cwd?: string } = {}) {
    this.cols = cols;
    this.rows = rows;
    this.title = initial.title ?? '';
    this.cwd = initial.cwd ?? '';
  }

  private active(): GhosttyGrid {
    if (!this.grid) this.grid = new GhosttyGrid(this.cols, this.rows);
    if (this.grid instanceof GhosttyGrid) return this.grid;
    throw new Error('terminal: program has exited');
  }

  retire() {
    const grid = this.grid;
    if (!(grid instanceof GhosttyGrid)) return;
    this.grid = grid.finalText();
    grid.dispose();
  }

  dispose() {
    if (this.grid instanceof GhosttyGrid) this.grid.dispose();
    this.grid = undefined;
  }

  resize(cols: number, rows: number) {
    const pulledHistory = this.grid ? this.active().resize(cols, rows) : false;
    this.cols = cols;
    this.rows = rows;
    return pulledHistory;
  }

  feed(chunk: Uint8Array): VtFeedDelta {
    const delta: VtFeedDelta = {};
    const grid = this.active();
    grid.feed(chunk, (payload) => {
      const parsed = parseOsc7501(payload);
      if (parsed) this.applyStatus(parsed, delta);
    });
    this.readMetadata(grid, delta);
    return delta;
  }

  restore(bytes: Uint8Array) {
    const grid = new GhosttyGrid(this.cols, this.rows, bytes);
    this.dispose();
    this.grid = grid;
    this.cols = grid.cols;
    this.rows = grid.rows;
    const delta: VtFeedDelta = {};
    this.readMetadata(grid, delta);
    return { cols: this.cols, rows: this.rows, delta };
  }

  snapshot(history = Infinity) {
    return this.active().snapshot(history);
  }

  screenText(): string {
    return this.readText();
  }

  readText(history = 0): string {
    if (!this.grid) return '';
    if (this.grid instanceof GhosttyGrid) return this.grid.format(history).toString();
    return this.grid.lines.slice(Math.max(0, this.grid.above - history)).join('\n');
  }

  /** HC observing clients (including saved history) consume styled VT. */
  paint(history = 0): Buffer {
    return Buffer.concat([Buffer.from([0x18]), this.active().paint(history), Buffer.from('\x1b[?9001l')]);
  }

  statusSnapshot(): StatusSnapshot {
    const records: Record<string, Status> = {};
    for (const [k, v] of Object.entries(this._records)) records[k] = { ...v };
    return {
      status: this._status ? { ...this._status } : null,
      status_ms: this._statusMs,
      records,
      reported: this._reported,
      turn: this._turn,
    };
  }

  // A full reset can clear both properties without sending an OSC.
  // Inspect the same Ghostty state for incremental writes and checkpoints.
  private readMetadata(grid: GhosttyGrid, delta: VtFeedDelta) {
    const title = clampField(grid.string('TITLE'));
    if (title !== this.title) this.title = delta.titleChanged = title;
    const cwd = parseOsc7Cwd(grid.string('PWD'));
    this.cwdReported = cwd !== null;
    if (cwd && cwd !== this.cwd) this.cwd = delta.cwdChanged = cwd;
  }

  hasStatus(): boolean {
    return this._status !== null || Object.keys(this._records).length > 0;
  }

  /** Clears the root status and all sub-records (e.g. on process exit or
   * returning to the root interactive shell). Returns the new snapshot when
   * any status was active. */
  clearStatus(): StatusSnapshot | undefined {
    if (!this.hasStatus()) return undefined;
    if (this._status?.state === 'working') this._turn++;
    this._status = null;
    this._records = {};
    this._statusMs = Date.now();
    return this.statusSnapshot();
  }

  private applyStatus(parsed: ParsedOsc7501, delta: VtFeedDelta): void {
    const prevState = this._status?.state ?? '';
    this._reported = true;
    this._statusMs = Date.now();
    if (parsed.scope) {
      if (parsed.clear || !parsed.status) {
        const prefix = parsed.scope + '/';
        for (const k of Object.keys(this._records)) {
          if (k === parsed.scope || k.startsWith(prefix)) delete this._records[k];
        }
      } else {
        if (!(parsed.scope in this._records) && Object.keys(this._records).length >= MAX_STATUS_RECORDS) {
          const oldest = Object.keys(this._records)[0];
          if (oldest) delete this._records[oldest];
        }
        this._records[parsed.scope] = parsed.status;
      }
    } else if (parsed.clear || !parsed.status) {
      this._status = null;
      this._records = {};
      if (prevState === 'working') this._turn++;
    } else {
      this._status = parsed.status;
      if (prevState === 'working' && parsed.status.state !== 'working') this._turn++;
    }
    delta.statusChanged = this.statusSnapshot();
  }
}

function linuxCmdline(pid: number): string[] | null {
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`);
    if (raw.length === 0) return null;
    const parts = raw.toString('utf8').split('\0');
    while (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
    return parts.length > 0 ? parts : null;
  } catch {
    return null;
  }
}

function linuxTpgid(pid: number): number | null {
  try {
    const s = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = s.lastIndexOf(')');
    if (close < 0) return null;
    const tpgid = Number(
      s
        .slice(close + 1)
        .trim()
        .split(/\s+/)[5],
    );
    return Number.isInteger(tpgid) && tpgid > 0 ? tpgid : null;
  } catch {
    return null;
  }
}

/** Resolves the terminal's current foreground process safely via `sys/proc.ts`
 * (and `/proc` on Linux). Returns `null` when unavailable. */
export function resolveForeground(
  rootPid: number | null | undefined,
  fallbackCwd: string,
  fallbackArgv: string[] | null = null,
): Foreground | null {
  if (!rootPid || rootPid <= 0) return null;
  try {
    if (process.platform === 'linux') {
      const tpgid = linuxTpgid(rootPid);
      const fgPid = tpgid && parentOf(tpgid) ? tpgid : rootPid;
      const info = parentOf(fgPid);
      if (!info) return null;
      const argv = linuxCmdline(fgPid) ?? (fgPid === rootPid ? fallbackArgv : [info.name]);
      let cwd = fallbackCwd;
      try {
        cwd = readlinkSync(`/proc/${fgPid}/cwd`);
      } catch {
        // keep fallbackCwd
      }
      return { pid: fgPid, name: info.name, argv, cwd };
    }
    if (process.platform === 'darwin') {
      // The leader of the terminal's foreground process group, as herdr-core
      // reports it: a shell's job, else the program the terminal runs (not
      // a short-lived child of it, such as a script's sleep).
      const root = parentOf(rootPid);
      if (!root) return null;
      const tpgid = tpgidOf(rootPid);
      const leader = tpgid !== null ? parentOf(tpgid) : null;
      const fgPid = tpgid !== null && leader ? tpgid : rootPid;
      const fgName = (fgPid === rootPid ? root : leader!).name;
      const argv =
        argvOf(fgPid) ?? (fgPid === rootPid && fallbackArgv?.length ? [...fallbackArgv] : [fgName || basename(fallbackArgv?.[0] ?? '')]);
      return { pid: fgPid, name: fgName, argv, cwd: cwdOf(fgPid) ?? fallbackCwd };
    }
  } catch {
    return null;
  }
  return null;
}

/** The working directory of a terminal's program (the shell): Linux's
 * /proc/<pid>/cwd, macOS's libproc; null when it cannot be read. */
export function processCwd(pid: number | null | undefined): string | null {
  if (!pid || pid <= 0) return null;
  try {
    if (process.platform === 'linux') return readlinkSync(`/proc/${pid}/cwd`);
    if (process.platform === 'darwin') return cwdOf(pid);
  } catch {
    // gone
  }
  return null;
}

function sameArgv(a: readonly string[] | null, b: readonly string[] | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Whether two foreground snapshots refer to the same process, argv and directory. */
export const sameForeground = (a: Foreground | null, b: Foreground | null): boolean =>
  !a || !b ? a === b : a.pid === b.pid && a.name === b.name && a.cwd === b.cwd && sameArgv(a.argv, b.argv);
