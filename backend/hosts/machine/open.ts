// `<slug> open [-g] PATH...`, and `<slug> PATH...` for a PATH that names
// no command (hosts/bun/main.ts): shows files and folders in the window
// that shows the terminal the command runs in, as VS Code's `code FILE` in
// its integrated terminal (docs/features/49-terminal-command.md). Paths are
// resolved against the shell's working directory and must exist; the
// request goes to the node of the terminal's core over <run>/open.sock,
// the socket beside the core's own (HC_TERMINAL_SOCKET), naming the
// terminal (HC_TERMINAL_ID). Outside a terminal of the product the command
// fails with a message saying so. It never waits for the file to close.
import { existsSync, realpathSync, statSync, type Stats } from 'node:fs';
import { connect } from 'node:net';
import { posix } from 'node:path';
import { parseArgs } from 'node:util';
import { HUB_BIN, NAME } from '#shared/lib/brand.ts';
import { Reader } from '#shared/lib/streamio.ts';
import {
  MAX_OPEN_FILES,
  MAX_OPEN_POSITION,
  OPEN_SOCK,
  OpenCode,
  readLine,
  validOpenPath,
  validTerminal,
  writeLine,
  type OpenFile,
  type OpenRequest,
  type OpenResponse,
} from '#shared/proto/agentproto/index.ts';

export const OPEN_USAGE = `usage: ${HUB_BIN} open [-g | --goto] [--] PATH[:LINE[:COL]]...
       ${HUB_BIN} PATH...
Shows files in the editor, and folders in the file explorer, of the window
that shows this terminal (a terminal ${NAME} started). PATH is relative to the
current directory; one named as a command of ${HUB_BIN} is given as ./PATH or
after "open". -g takes :LINE[:COL] at the end of PATH as the place to show.
`;

/** Exit statuses. */
export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;

/** How long the request may take, the hubs' answers included. */
const REQUEST_MS = 15_000;

export interface OpenIO {
  env: NodeJS.ProcessEnv;
  /** The process's working directory (process.cwd). */
  cwd(): string;
  stat(path: string): Stats;
  stderr: { write(s: string): unknown };
  timeoutMs?: number;
}

const defaultIO = (): OpenIO => ({ env: process.env, cwd: () => process.cwd(), stat: (p) => statSync(p), stderr: process.stderr });

/** The socket and terminal of the product's terminal core the process
 * runs in, from the variables herdr-core gives its terminals' programs;
 * null when it runs in none. */
export function terminalOf(env: NodeJS.ProcessEnv): { socket: string; terminal: string } | null {
  const core = env.HC_TERMINAL_SOCKET ?? '';
  const terminal = env.HC_TERMINAL_ID ?? '';
  if (!core.startsWith('/') || !validTerminal(terminal)) return null;
  return { socket: posix.join(posix.dirname(core), OPEN_SOCK), terminal };
}

/** Whether the process runs in a terminal of the product: one of a core
 * whose node serves open.sock beside the core's socket. */
export function inProductTerminal(env: NodeJS.ProcessEnv = process.env): boolean {
  const t = terminalOf(env);
  return !!t && existsSync(t.socket);
}

/** The shell's working directory: $PWD when it is that directory (the
 * name the user knows it by, through links), else the process's. */
export function workingDir(io: Pick<OpenIO, 'env' | 'cwd' | 'stat'>): string {
  const cwd = io.cwd();
  const pwd = io.env.PWD ?? '';
  if (!pwd.startsWith('/') || pwd === cwd) return cwd;
  try {
    const a = io.stat(pwd);
    const b = io.stat(cwd);
    if (a.dev === b.dev && a.ino === b.ino) return posix.normalize(pwd);
  } catch {
    // as the process has it
  }
  return cwd;
}

/** PATH[:LINE[:COL]] as -g takes it; the path alone when it ends in no
 * number. */
export function parseGoto(arg: string): { path: string; line?: number; col?: number } {
  const m = /^(.*?):(\d+)(?::(\d+))?$/.exec(arg);
  if (!m || m[1] === '') return { path: arg };
  const line = Number(m[2]);
  const col = m[3] === undefined ? undefined : Number(m[3]);
  return { path: m[1], ...(line >= 1 ? { line } : {}), ...(line >= 1 && col !== undefined && col >= 1 ? { col } : {}) };
}

/** p, relative to dir, as the file system resolves it: a ".." leaves the
 * directory a link before it leads to, not the link's name, so "link/../f"
 * is the f beside the link's target (folding it away as text would name
 * another file, one that may exist too). The path up to the last ".." is
 * resolved through its links; the names after it stay as given, a link
 * among them included, so a file is shown by the name the user typed.
 * realpath(3) itself: Node's realpathSync folds ".." as text first. */
export function fsPath(dir: string, p: string, realpath: (p: string) => string = realpathSync.native): string {
  const parts = (p.startsWith('/') ? p : `${dir}/${p}`).split('/');
  const last = parts.lastIndexOf('..');
  if (last < 0) return posix.resolve('/', ...parts);
  return posix.resolve(realpath(parts.slice(0, last + 1).join('/') || '/'), ...parts.slice(last + 1));
}

/** The files to open: each argument resolved against dir as the file
 * system resolves it (fsPath), checked to be a file or folder there; the
 * first problem as a message otherwise. */
export function resolveFiles(
  args: readonly string[],
  dir: string,
  goto: boolean,
  stat: OpenIO['stat'],
  realpath: (p: string) => string = realpathSync.native,
): OpenFile[] | string {
  const files: OpenFile[] = [];
  for (const arg of args) {
    if (arg === '') return 'an empty path names no file';
    const g = goto ? parseGoto(arg) : { path: arg };
    const shown = `${JSON.stringify(arg)}: not a path that can be shown`;
    if (!validOpenPath(posix.resolve(dir, g.path))) return shown;
    let path: string;
    let st: Stats;
    try {
      path = fsPath(dir, g.path, realpath);
      if (!validOpenPath(path)) return shown;
      st = stat(path);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return `${arg}: no such file or directory`;
      if (code === 'EACCES') return `${arg}: permission denied`;
      return `${arg}: ${(e as Error).message}`;
    }
    const at = (n?: number) => (n !== undefined && n <= MAX_OPEN_POSITION ? n : undefined);
    if (st.isDirectory()) files.push({ path, dir: true });
    else if (st.isFile()) {
      const line = at(g.line);
      const col = line !== undefined ? at(g.col) : undefined;
      files.push({ path, ...(line !== undefined ? { line } : {}), ...(col !== undefined ? { col } : {}) });
    } else return `${arg}: not a file or folder`;
  }
  return files;
}

/** What a refusal of the node means to the user. */
export function refusalText(r: OpenResponse): string {
  switch (r.code) {
    case OpenCode.NoHub:
      return `no ${NAME} hub is connected to this machine`;
    case OpenCode.NoWindow:
      return `no ${NAME} window shows this terminal`;
    case OpenCode.Busy:
      return 'too many files were opened just now; try again in a moment';
    case OpenCode.Unsupported:
      return `the ${NAME} hub showing this machine opens no files (an earlier release)`;
    default:
      return `the request was refused${r.error ? ` (${r.error})` : ''}`;
  }
}

/** Sends req on the socket: the node's answer. */
async function request(socket: string, req: OpenRequest, timeoutMs: number): Promise<OpenResponse> {
  const c = connect(socket);
  const timer = setTimeout(() => c.destroy(new Error('no answer in time')), timeoutMs);
  try {
    await new Promise<void>((res, rej) => c.once('connect', res).once('error', rej));
    await writeLine(c, req);
    return await readLine<OpenResponse>(new Reader(c));
  } finally {
    clearTimeout(timer);
    c.destroy();
  }
}

/** `open` (argv after it), or the paths given in place of a command
 * (implicit): the exit status. An implicit call outside a terminal of the
 * product is the command line's usage error, as before there was one. */
export async function openCommand(argv: string[], o: { implicit?: boolean; usage?: string; io?: OpenIO } = {}): Promise<number> {
  const io = o.io ?? defaultIO();
  const fail = (msg: string, status = EXIT_FAILED) => {
    io.stderr.write(`${HUB_BIN}: ${msg}\n`);
    return status;
  };
  const t = terminalOf(io.env);
  if (o.implicit && (!t || !existsSync(t.socket))) {
    io.stderr.write(o.usage ?? OPEN_USAGE);
    return EXIT_USAGE;
  }
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: { goto: { type: 'boolean', short: 'g', default: false }, help: { type: 'boolean', short: 'h', default: false } },
      strict: true,
      allowPositionals: true,
    });
  } catch (e) {
    io.stderr.write(`${(e as Error).message}\n${OPEN_USAGE}`);
    return EXIT_USAGE;
  }
  if (parsed.values.help) {
    io.stderr.write(OPEN_USAGE);
    return EXIT_OK;
  }
  const paths = parsed.positionals;
  if (paths.length === 0) {
    io.stderr.write(OPEN_USAGE);
    return EXIT_USAGE;
  }
  if (paths.length > MAX_OPEN_FILES) return fail(`at most ${MAX_OPEN_FILES} paths at once`, EXIT_USAGE);
  if (!t) return fail(`open shows files in the window of a terminal ${NAME} started; this is not one`);
  const files = resolveFiles(paths, workingDir(io), parsed.values.goto ?? false, io.stat);
  if (typeof files === 'string') return fail(files);
  let r: OpenResponse;
  try {
    r = await request(t.socket, { terminal: t.terminal, files }, io.timeoutMs ?? REQUEST_MS);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ECONNREFUSED')
      return fail(
        `no ${NAME} node opens files for this terminal (${t.socket}): it is not a terminal ${NAME} started, or its machine runs an earlier release`,
      );
    return fail(`asking the node: ${(e as Error).message}`);
  }
  if (!r?.ok) return fail(refusalText(r ?? { ok: false }));
  return EXIT_OK;
}
