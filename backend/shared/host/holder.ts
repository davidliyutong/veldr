import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { HOLDER_BIN } from '../lib/brand.ts';
import { ensurePrivateDir } from './hostdirs.ts';

export const HOLDER_PINS = 'holder-pins';

/** A Chat Host may outlive an upgrade of the terminal core. Keep its
 * executable pinned independently of the stable path used for macOS TCC.
 * The standalone host has only Node built-ins, so leases name a local PID.
 * PID reuse can only prolong retention. */
export async function pinHolder(host: string, digest: string): Promise<string> {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw Error('invalid holder digest');
  const dir = join(host, HOLDER_PINS, digest);
  await ensurePrivateDir(dirname(dir));
  await ensurePrivateDir(dir);
  await mkdir(join(dir, 'use.' + process.pid), { recursive: true, mode: 0o700 });
  return join(dir, HOLDER_BIN);
}
