import { constants } from 'node:fs';
import { link, open, lstat, readFile, readdir, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { HOLDER_BIN } from '#shared/lib/brand.ts';
import { developmentHolder } from '#shared/lib/holder.ts';
import { HOLDER_PINS, pinHolder } from '#shared/host/holder.ts';
import { ensurePrivateDir } from '#shared/host/hostdirs.ts';
import { waitMs } from '#shared/lib/wait.ts';
import { tryLock } from './sys/fs.ts';
import type { Logger } from '#shared/lib/log.ts';
import { daemonRunning } from './sys/proc.ts';
import { carriedFile, ExecutableFile, installCarried, validDigest, type Carried } from './exefile.ts';

async function sourceBuild(): Promise<Carried> {
  // Only possible outside a compiled host. Stage the development binary by
  // the same rules as a carried helper, including the standalone host pin.
  const helper = new ExecutableFile(developmentHolder());
  const digest = await helper.digest();
  if (!digest) throw Error('missing development process holder');
  return { digest, gz: async () => gzipSync(await readFile(helper.path), { level: 1 }) };
}

// A second installer can invalidate the first one's inode check even when
// both publish identical bytes. Hold the lock through the final readback.
async function holdPins(root: string, operation: 'prepare' | 'prune') {
  const file = await open(join(root, '.lock'), constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const started = Date.now();
    while (!tryLock(file.fd)) {
      if (operation === 'prune' || Date.now() - started >= 10_000) throw Error('holder cache busy');
      await waitMs(20);
    }
    return file;
  } catch (e) {
    await file.close();
    throw e;
  }
}

export async function prepareHolder(host: string, supplied?: Carried) {
  const name = HOLDER_BIN + '.gz';
  const carried = supplied ?? (await carriedFile(name)) ?? (await sourceBuild());
  const root = join(host, HOLDER_PINS);
  await ensurePrivateDir(root);
  const lease = await holdPins(root, 'prepare');
  try {
    const path = await pinHolder(host, carried.digest);
    // Only termcore installs the fixed per-host path. Share that inode when
    // possible. A concurrent upgrade or a missing link still needs verification.
    const installed = join(host, HOLDER_BIN);
    if (!(await lstat(path).catch(() => null)) && (await new ExecutableFile(installed).digest()) === carried.digest) {
      await link(installed, path).catch(() => {});
    }
    await installCarried(name, path, carried);
    return { path, digest: carried.digest };
  } finally {
    await lease.close();
  }
}

const UNUSED_MS = 14 * 24 * 60 * 60_000;

/** Only this host can prove the owners gone. Never remove an unknown
 * entry or recursively descend into a pin. */
export async function pruneHolderPins(host: string, now: Date, logger: Logger): Promise<void> {
  const root = join(host, HOLDER_PINS);
  if (!(await lstat(root).catch(() => null))?.isDirectory()) return;
  const lease = await holdPins(root, 'prune').catch(() => null);
  if (!lease) return;
  try {
    for (const digest of await readdir(root).catch(() => [])) {
      if (!validDigest(digest)) continue;
      const dir = join(root, digest);
      try {
        const stat = await lstat(dir);
        if (!stat.isDirectory() || stat.uid !== process.getuid!()) continue;
        let used = false;
        for (const name of await readdir(dir)) {
          if (name === HOLDER_BIN) continue;
          const match = /^use\.([1-9][0-9]*)$/.exec(name);
          if (!match || daemonRunning(Number(match[1]))) used = true;
          else await rmdir(join(dir, name));
        }
        if (used || now.getTime() - (await lstat(dir)).mtimeMs < UNUSED_MS) continue;
        const path = join(dir, HOLDER_BIN);
        const file = await lstat(path).catch(() => null);
        if (file?.isFile() && file.uid === process.getuid!()) await unlink(path);
        await rmdir(dir);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') logger(`prune holder pin: ${(e as Error).message}`);
      }
    }
  } finally {
    await lease.close();
  }
}
