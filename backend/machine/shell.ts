// The program a terminal of the core runs when it is given none, as
// herdr-core chooses it (its config.toml's `shell`, else $SHELL, a login
// shell on macOS): the `term-env` trampoline starts it for a terminal with
// vault presets, and the node tells hubs of it (Info.shell), which start it
// themselves without the core's variables (isolatedRun of the hc protocol).
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { userHomeDir } from '#shared/host/hostdirs.ts';

export function defaultShell(env: NodeJS.ProcessEnv = process.env): string[] {
  try {
    const cfgBase = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME !== '' ? env.XDG_CONFIG_HOME : posix.join(userHomeDir(), '.config');
    const raw = readFileSync(posix.join(cfgBase, 'herdr-core', 'config.toml'), 'utf8');
    const parsed = Bun.TOML.parse(raw) as { shell?: unknown };
    if (
      Array.isArray(parsed.shell) &&
      parsed.shell.length > 0 &&
      parsed.shell.every((s): s is string => typeof s === 'string') &&
      parsed.shell[0] !== ''
    ) {
      return parsed.shell;
    }
  } catch {
    // no config.toml or no valid shell override
  }
  const sh = env.SHELL && env.SHELL !== '' ? env.SHELL : '/bin/sh';
  return process.platform === 'darwin' ? [sh, '-l'] : [sh];
}
