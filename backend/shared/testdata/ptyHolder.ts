import { execFileSync } from 'node:child_process';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PTY_HOLDER_BIN } from '../lib/brand.ts';

// A cold host build compiles Ghostty VT and SQLite via Zig. Linux CI can supply
// prebuilt native helpers to containers without the Zig toolchain.
export const HOLDER_BUILD_TIMEOUT_MS = 300_000;

export function testHolder(dir: string): string {
  if (process.env.PTY_HOLDER_BIN) return process.env.PTY_HOLDER_BIN;
  const path = posix.join(dir, PTY_HOLDER_BIN);
  const build = fileURLToPath(new URL('../../../native/build.sh', import.meta.url));
  execFileSync(build, ['host', 'pty-holder', path]);
  return path;
}

export function testTermcore(dir: string): string {
  if (process.env.TERMCORE_BIN) return process.env.TERMCORE_BIN;
  const path = posix.join(dir, 'termcore');
  const build = fileURLToPath(new URL('../../../native/build.sh', import.meta.url));
  execFileSync(build, ['host', 'termcore', path]);
  return path;
}
