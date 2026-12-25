// How a JavaScript runtime of the machine runs the product's code. Every
// place that starts one (the probe, the chat host, its collab-mcp) builds
// its command here: bun would otherwise run the preload of a bunfig.toml and
// read a .env in the directory it starts in, which for collab-mcp is the
// agent's project.
import { UNSET_FOREIGN_RUNTIME_VARS } from '../../../backend/shared/lib/bunenv.ts';
import { ENV_PREFIX } from '../../../backend/shared/lib/brand.ts';

export type ExternalRuntimeKind = 'node' | 'bun';

export function runtimeArgv(kind: ExternalRuntimeKind, bin: string, ...args: string[]): string[] {
  return kind === 'bun' ? [bin, '--config=/dev/null', '--no-env-file', ...args] : [bin, ...args];
}

const KEPT_NODE_OPTIONS = `${ENV_PREFIX}KEPT_NODE_OPTIONS`;

// A runtime reads these variables before any script of ours, and only a
// process between the terminal core and the runtime can take them out of the
// terminal core's environment. exec keeps the terminal's process the host.
const CLEAN_START = `${UNSET_FOREIGN_RUNTIME_VARS}; if [ "\${NODE_OPTIONS+x}" ]; then export ${KEPT_NODE_OPTIONS}="$NODE_OPTIONS"; unset NODE_OPTIONS; fi; exec "$@"`;

/** The command that runs argv without the variables that change what a
 * runtime does. NODE_OPTIONS is the user's and may be meant for the agents,
 * so the program gets it back with restoreNodeOptions. */
export function cleanStart(argv: readonly string[]): string[] {
  return ['/bin/sh', '-c', CLEAN_START, 'sh', ...argv];
}

/** Gives env the NODE_OPTIONS that cleanStart kept from the runtime. */
export function restoreNodeOptions(env: NodeJS.ProcessEnv = process.env): void {
  const kept = env[KEPT_NODE_OPTIONS];
  if (kept === undefined) return;
  delete env[KEPT_NODE_OPTIONS];
  env.NODE_OPTIONS = kept;
}
