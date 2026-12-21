import { execFileSync } from 'node:child_process';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';

// A cold host build also compiles libghostty-vt. Linux CI can supply the
// already built native helper to containers without the Zig toolchain.
export const HOLDER_BUILD_TIMEOUT_MS = 300_000;

export function testHolder(dir: string): string {
  if (process.env.PTY_HOLDER_BIN) return process.env.PTY_HOLDER_BIN;
  const path = posix.join(dir, 'pty-holder');
  const build = fileURLToPath(new URL('../../../native/build.sh', import.meta.url));
  execFileSync(build, ['host', 'pty-holder', path]);
  return path;
}
