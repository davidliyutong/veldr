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

/** The variables of the core's session and socket. */
export const CORE_VARS: readonly string[] = ['HC_SESSION', 'HC_SOCKET'];

/** The program that starts another without some variables. */
export const ENV_BIN = '/usr/bin/env';

/** terminal.run's params with the program started through env without
 * CORE_VARS: the argv given, the line given as herdr-core runs a line (sh
 * -c), else the machine's shell as the core would choose it (shell, from
 * the node's hello; without it the params stay as they are). Params the
 * core would refuse (argv not strings, both argv and line) stay too, for
 * the core to refuse. */
export function isolatedRun(params: Record<string, unknown>, shell: readonly string[] | undefined): Record<string, unknown> {
  const { argv, line } = params;
  const given = argv !== undefined && argv !== null && !(Array.isArray(argv) && argv.length === 0);
  const lined = line !== undefined && line !== null;
  if (given && lined) return params;
  let target: readonly string[] | undefined;
  if (given) {
    if (!Array.isArray(argv) || !argv.every((a) => typeof a === 'string' && a !== '' && !a.includes('\0'))) return params;
    target = argv as string[];
  } else if (lined) {
    if (typeof line !== 'string' || line.includes('\0')) return params;
    target = ['sh', '-c', line];
  } else target = shell?.length ? shell : undefined;
  if (!target) return params;
  const out: Record<string, unknown> = { ...params, argv: [ENV_BIN, ...CORE_VARS.flatMap((v) => ['-u', v]), ...target] };
  delete out.line;
  return out;
}
