// What the programs of the instance's terminal core do not see of it: the
// variables by which herdr-core names its session and socket. herdr-core
// gives every program of its terminals HC_SESSION (and HC_SOCKET, inherited
// from the node that started it), by which a herdr-core client run there (an
// app with a core of its own, `hc`) would take this core for its own: its
// terminals would be started in it, outside the layouts, and a newer
// herdr-core would take the session over (`server restart`, `update`). The
// hub starts the terminals' programs without them (isolatedRun); the
// `term-env` trampoline, which starts those with a workspace's vault
// presets, drops them too. The core's other variables stay: HC_SCOPE (its
// sweep finds the programs by it), HC_TERMINAL_ID and HC_TERMINAL_SOCKET
// (a client uses those only for the core it targets).
//
// The terminals the hub starts also find the product's command (`<slug>`,
// which opens files in the window that shows its terminal) first in PATH:
// the program is started through a POSIX shell that puts the node's
// directory of the command (agentproto Info.cli_dir) before the PATH it
// inherited and execs it (withPath), as VS Code's server puts its remote
// CLI first in its terminals' PATH. Shell startup files that set PATH
// outright drop it.

/** The variables of the core's session and socket. */
export const CORE_VARS: readonly string[] = ['HC_SESSION', 'HC_SOCKET'];

/** The variables every terminal core gives its terminals' programs: the
 * core's socket (whose directory has the node's sockets: env.sock,
 * open.sock) and the terminal's address. herdr-core names them so; the
 * node's own core sets the same. */
export const TERMINAL_VARS = { socket: 'HC_TERMINAL_SOCKET', id: 'HC_TERMINAL_ID' } as const;

/** The program that starts another without some variables. */
export const ENV_BIN = '/usr/bin/env';

/** The shell that starts a program with a directory first in PATH. */
export const SH_BIN = '/bin/sh';

/** The script SH_BIN runs (withPath): $1 is the directory, put first in
 * PATH unless PATH has it already (a PATH empty or unset becomes the
 * directory and /usr/bin:/bin, so that a program named without a path is
 * still found), and the rest is the program, exec'd in its place. */
export const PATH_SCRIPT = 'case ":${PATH-}:" in *":$1:"*) ;; *) PATH="$1:${PATH:-/usr/bin:/bin}"; export PATH;; esac; shift; exec "$@"';

/** Whether dir can go into PATH: absolute, and without ":" (PATH's
 * separator), NUL or line breaks. */
export const validPathDir = (dir: string): boolean => dir.startsWith('/') && !/[:\0\n\r]/.test(dir);

/** target started with dir first in PATH (PATH_SCRIPT). */
export function withPath(target: readonly string[], dir: string): string[] {
  return [SH_BIN, '-c', PATH_SCRIPT, 'sh', dir, ...target];
}

/** argv without the withPath prefix wherever it starts (after an env
 * prefix, or after the term-env trampoline's token); undefined when it has
 * none. */
export function stripPath(argv: readonly unknown[]): unknown[] | undefined {
  for (let i = 0; i + 4 < argv.length; i++)
    if (argv[i] === SH_BIN && argv[i + 1] === '-c' && argv[i + 2] === PATH_SCRIPT) return [...argv.slice(0, i), ...argv.slice(i + 5)];
  return undefined;
}

/** The program terminal.run's params start: the argv given, the line given
 * as herdr-core runs a line (sh -c), else the machine's shell as the core
 * would choose it (shell, from the node's hello); undefined without one,
 * or for params the core would refuse (argv not strings, both argv and
 * line). */
export function runTarget(params: Record<string, unknown>, shell: readonly string[] | undefined): readonly string[] | undefined {
  const { argv, line } = params;
  const given = argv !== undefined && argv !== null && !(Array.isArray(argv) && argv.length === 0);
  const lined = line !== undefined && line !== null;
  if (given && lined) return undefined;
  if (given) {
    if (!Array.isArray(argv) || !argv.every((a) => typeof a === 'string' && a !== '' && !a.includes('\0'))) return undefined;
    return argv as string[];
  }
  if (lined) return typeof line !== 'string' || line.includes('\0') ? undefined : ['sh', '-c', line];
  return shell?.length ? shell : undefined;
}

/** terminal.run's params with the program (runTarget) started through env
 * without CORE_VARS, and with pathDir first in PATH when given (withPath;
 * the node's Info.cli_dir); without a program the params stay as they are,
 * for the core to choose the shell or refuse them. */
export function isolatedRun(
  params: Record<string, unknown>,
  shell: readonly string[] | undefined,
  pathDir?: string,
): Record<string, unknown> {
  let target = runTarget(params, shell);
  if (!target) return params;
  if (pathDir && validPathDir(pathDir)) target = withPath(target, pathDir);
  const out: Record<string, unknown> = { ...params, argv: [ENV_BIN, ...CORE_VARS.flatMap((v) => ['-u', v]), ...target] };
  delete out.line;
  return out;
}
