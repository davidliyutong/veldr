// Bounds the disk the agent uses on a machine (AGENTS.md rule 6,
// docs/deployment.md#remote-resources): old uploads go, other hosts'
// directories unused for long go, installs that did not finish go, what a
// node that ended midway left (uploads' temporary files beside their
// targets, pending.ts; sockets bound but not yet renamed into place,
// sockets.ts) goes, and this agent's build and this host's directories are
// touched,
// so that other hubs' and hosts' cleanups keep them (an upload removes
// builds unused for 14 days, transport/ssh.ts). Every call is
// asynchronous: the node's thread never waits for the file system. A link
// is never followed: what it names is not this data directory's.
import type { Stats } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { posix } from 'node:path';
import { AGENT_DIR, DATA_DIR_NAME, HOLDER_BIN } from '#shared/lib/brand.ts';
import * as hostid from '#shared/host/hostid.ts';
import { HOLDER_PINS } from '#shared/host/holder.ts';
import { pruneHolderPins } from './holder.ts';
import { sweepPending } from './pending.ts';
import { pruneTempSockets } from './sockets.ts';
import { installation } from '#shared/host/executable.ts';
import { HOSTS_DIR } from '#shared/host/hostdirs.ts';
import type { Logger } from '#shared/lib/log.ts';

const DAY = 24 * 60 * 60_000;
/** Uploads are kept this long. */
export const UPLOAD_RETENTION_MS = 7 * DAY;
/** Other hosts' directories lose their files after this long unused,
 * except the terminal core's executable, which a core that ran all along
 * may still run from (removing it on NFS would end that core); the whole
 * directory goes after HOST_EXE_RETENTION_MS. A host with Pipe leases
 * can only be retired on the machine that owns those leases. */
export const HOST_RETENTION_MS = 30 * DAY;
export const HOST_EXE_RETENTION_MS = 180 * DAY;
/** A build's file an install left behind (the hub's upload, the machine's
 * download or the local install was interrupted) goes after this long. */
export const STAGING_RETENTION_MS = 60 * 60_000;
/** Content-addressed resumable build partials (.partial.<sha256>) survive
 * transient disconnects and are cleaned up after 24 hours. */
export const PARTIAL_RETENTION_MS = DAY;
/** A .partial.<sha256>.lock with no identifiable holder past this limit is
 * considered stale and removed. */
export const STALE_LOCK_MS = 30 * 60_000;
/** How often a running agent applies its rules: a node runs for weeks. */
export const HOUSEKEEP_MS = DAY;

/** The temporary files of an install: the ssh script's .upload.<pid> (the
 * executable) with its .in/.rc/.err/.st scratch files, and the local install's
 * <name>.upload.<pid>. */
const STAGED = /^\.upload\.\d+(\.in|\.rc|\.err|\.st)?$|\.upload\.\d+$/;
/** Content-addressed partial build payloads and their lock directories. */
const PARTIAL = /^\.partial\.[a-f0-9]{64}$/;
const PARTIAL_LOCK = /^\.partial\.[a-f0-9]{64}\.lock$/;

const touch = async (p: string, now: Date) => {
  try {
    await fsp.utimes(p, now, now);
  } catch {
    // not there
  }
};

/** The directory this build runs from, which housekeeping touches: the
 * build's directory under the agents' directory (<home>/<AGENT_DIR>/<v>),
 * when it runs from one. */
export function ownDirs(file = installation()): string[] {
  const build = posix.dirname(file);
  return posix.basename(posix.dirname(build)) === 'agent' ? [build] : [];
}

/** The entries of dir, none when it cannot be read. */
async function entries(dir: string): Promise<string[]> {
  try {
    return await fsp.readdir(dir);
  } catch {
    return [];
  }
}

// A Chat Host can live for months without a node. A PID, lock or
// timestamp on another machine cannot prove that it has exited.
async function hasForeignPins(host: string) {
  try {
    await fsp.lstat(posix.join(host, HOLDER_PINS));
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

/** Entries of another host's directory kept as long as the directory. */
const HOST_EXECUTABLES: ReadonlySet<string> = new Set(['hc', HOLDER_BIN, 'termcore', 'chat-host.mjs']);

/** The node's own terminal core's state (termcore/store.ts): one database
 * per host id beside the hosts' directories; another host's goes once it
 * has not been used for HOST_EXE_RETENTION_MS, as that host's directory:
 * its veldr-holders may run on without a node, and a database gone would
 * leave them nameless (a hidden terminal among them). */
const TERMCORE_DB = /^termcore-(.+)\.db(-wal|-shm)?$/;

export async function pruneTermcoreDBs(base: string, mine: string, now: Date, logger: Logger): Promise<void> {
  for (const name of await entries(base)) {
    const m = TERMCORE_DB.exec(name);
    if (!m) continue;
    const p = posix.join(base, name);
    if (m[1] === mine) {
      await touch(p, now);
      continue;
    }
    try {
      const st = await fsp.lstat(p);
      if (!st.isFile() || now.getTime() - st.mtimeMs < HOST_EXE_RETENTION_MS) continue;
      if (!hostid.validKey(m[1]!) || (await hasForeignPins(posix.join(base, HOSTS_DIR, m[1]!)))) continue;
      await fsp.rm(p, { force: true });
    } catch (e) {
      logger(`prune ${name}: ${(e as Error).message}`);
    }
  }
}

/** Applies the retention rules once. */
export async function housekeepOnce(
  base: string,
  host: string,
  logger: Logger,
  now = new Date(),
  own = ownDirs(),
  isUploadActive?: (uploadId: string) => boolean,
): Promise<void> {
  for (const d of own) await touch(d, now);
  await touch(host, now);
  // The Xvfb packages' host directory (the default instance's).
  const home = posix.dirname(base);
  const xvfb = posix.join(home, DATA_DIR_NAME, HOSTS_DIR, posix.basename(host));
  if (xvfb !== host) await touch(xvfb, now);
  await pruneOlder(posix.join(base, 'uploads'), now.getTime() - UPLOAD_RETENTION_MS, logger);
  await pruneOlder(posix.join(host, 'cs-data', 'logs'), now.getTime() - UPLOAD_RETENTION_MS, logger);
  await pruneHosts(posix.join(base, HOSTS_DIR), posix.basename(host), now, logger);
  await pruneHolderPins(host, now, logger);
  await pruneTermcoreDBs(base, hostid.id(), now, logger);
  // Uploads' temporary files a node that ended left beside their targets (respecting active leases).
  await sweepPending(host, logger, now.getTime(), { isUploadActive });
  await pruneStaged([posix.join(home, AGENT_DIR)], now.getTime() - STAGING_RETENTION_MS, logger, {
    nowMs: now.getTime(),
    partialCutoff: now.getTime() - PARTIAL_RETENTION_MS,
    lockCutoff: now.getTime() - STALE_LOCK_MS,
  });
}

/** Other hosts' directories in dir; mine is this host's, and those this
 * machine made under another name stay too (hostid.ofThisMachine: only
 * their user removes what the host did not adopt), as do any other
 * machine's ambiguous multi-candidate legacy directories sharing a
 * machine-id suffix on a shared home. An entry that is not a directory
 * itself (a link to one) is left alone. */
export async function pruneHosts(dir: string, mine: string, now: Date, logger: Logger): Promise<void> {
  const dirs: Array<{ name: string; p: string; st: Stats }> = [];
  for (const name of await entries(dir)) {
    const p = posix.join(dir, name);
    let st;
    try {
      st = await fsp.lstat(p);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    dirs.push({ name, p, st });
  }
  const ambiguous = hostid.ambiguousLegacySuffixes(dirs.map((d) => d.name));
  for (const { name, p, st } of dirs) {
    if (name === mine || hostid.ofThisMachine(name) || ambiguous.has(hostid.legacyKeySuffix(name))) continue;
    const age = now.getTime() - st.mtimeMs;
    if (age < HOST_RETENTION_MS) continue;
    if (await hasForeignPins(p)) continue;
    if (age >= HOST_EXE_RETENTION_MS) {
      try {
        await fsp.rm(p, { recursive: true, force: true });
      } catch (e) {
        logger(`prune host ${name}: ${(e as Error).message}`);
      }
      continue;
    }
    for (const f of await entries(p)) {
      // The executables a host's terminals run from (its veldr-holders, a
      // herdr-core) stay with the host's directory: removing one under a
      // terminal would leave nothing to restart it from.
      if (HOST_EXECUTABLES.has(f)) continue;
      try {
        await fsp.rm(posix.join(p, f), { recursive: true, force: true });
      } catch (e) {
        logger(`prune host ${name}: ${(e as Error).message}`);
      }
    }
    // Removing changed the directory's time: keep its age.
    try {
      await fsp.utimes(p, st.atime, st.mtime);
    } catch {
      // gone
    }
  }
}

/** Removes the direct children of dir not modified since cutoff (ms), by
 * their own time (a link's, not its target's). */
export async function pruneOlder(dir: string, cutoff: number, logger: Logger): Promise<void> {
  for (const name of await entries(dir)) {
    const p = posix.join(dir, name);
    try {
      if ((await fsp.lstat(p)).mtimeMs > cutoff) continue;
      await fsp.rm(p, { recursive: true, force: true });
    } catch (e) {
      logger(`prune ${name}: ${(e as Error).message}`);
    }
  }
}

async function claimDirectory(path: string): Promise<boolean> {
  try {
    await fsp.mkdir(path, { mode: 0o700 });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Removes what interrupted installs left in the builds' and runtimes'
 * directories (dirs: their parents): scratch .upload.* past cutoff (1h),
 * resumable .partial.<sha256> past partialCutoff (24h), and stale
 * .partial.<sha256>.lock directories whose holder exited or whose PID is missing past
 * lockCutoff (30m). Never follows symlinks. */
export async function pruneStaged(
  dirs: string[],
  cutoff: number,
  logger: Logger,
  opts?: { nowMs?: number; partialCutoff?: number; lockCutoff?: number },
): Promise<void> {
  const nowMs = opts?.nowMs ?? cutoff + STAGING_RETENTION_MS;
  const partialCutoff = opts?.partialCutoff ?? nowMs - PARTIAL_RETENTION_MS;
  const lockCutoff = opts?.lockCutoff ?? nowMs - STALE_LOCK_MS;
  for (const parent of dirs)
    for (const d of await entries(parent)) {
      const dir = posix.join(parent, d);
      try {
        if (!(await fsp.lstat(dir)).isDirectory()) continue;
      } catch {
        continue;
      }
      for (const name of await entries(dir)) {
        const p = posix.join(dir, name);
        if (STAGED.test(name)) {
          try {
            const st = await fsp.lstat(p);
            if (!st.isFile() || st.mtimeMs > cutoff) continue;
            await fsp.rm(p, { force: true });
          } catch (e) {
            logger(`prune ${name}: ${(e as Error).message}`);
          }
          continue;
        }
        if (PARTIAL.test(name)) {
          try {
            const st = await fsp.lstat(p);
            if ((!st.isFile() && !st.isSymbolicLink()) || st.mtimeMs > partialCutoff) continue;
            // Claim the installer lock before removing an old partial. A live
            // installer may have resumed the file since the directory scan.
            const lock = p + '.lock';
            if (!(await claimDirectory(lock))) continue;
            try {
              const current = await fsp.lstat(p);
              if (current.mtimeMs <= partialCutoff) await fsp.rm(p, { force: true });
            } finally {
              await fsp.rmdir(lock);
            }
          } catch (e) {
            logger(`prune ${name}: ${(e as Error).message}`);
          }
          continue;
        }
        if (PARTIAL_LOCK.test(name)) {
          try {
            const st = await fsp.lstat(p);
            if (st.isSymbolicLink()) {
              await fsp.rm(p, { force: true });
              continue;
            }
            if (!st.isDirectory()) continue;
            // Serialize stale-lock removal with SSH installers and recheck
            // the directory after winning the reclaim race.
            const guard = p + '.reclaim';
            if (!(await claimDirectory(guard))) continue;
            try {
              const current = await fsp.lstat(p);
              if (!current.isDirectory() || current.ino !== st.ino) continue;
              const pidText = await fsp.readFile(posix.join(p, 'pid'), 'utf8').catch(() => '');
              const pid = Number(pidText.trim());
              const stale = Number.isInteger(pid) && pid > 0 ? !pidAlive(pid) : current.mtimeMs <= lockCutoff;
              if (stale) await fsp.rm(p, { recursive: true, force: true });
            } finally {
              await fsp.rmdir(guard);
            }
          } catch (e) {
            logger(`prune ${name}: ${(e as Error).message}`);
          }
        }
      }
    }
}

/** Runs housekeeping now and every everyMs until signal ends, with the
 * features' own rules. */
export async function housekeep(o: {
  base: string;
  host: string;
  /** The run directory, whose sockets listenUnix left go. */
  run?: string;
  logger: Logger;
  signal: AbortSignal;
  everyMs?: number;
  isUploadActive?: (uploadId: string) => boolean;
  extra?: Array<(now: Date) => void | Promise<void>>;
}): Promise<void> {
  while (!o.signal.aborted) {
    const now = new Date();
    await housekeepOnce(o.base, o.host, o.logger, now, ownDirs(), o.isUploadActive);
    if (o.run) await pruneTempSockets(o.run, now.getTime(), o.logger);
    for (const f of o.extra ?? [])
      try {
        await f(now);
      } catch (e) {
        o.logger(`housekeeping: ${(e as Error).message}`);
      }
    await new Promise<void>((r) => {
      // Ended while the rules ran: no wait.
      if (o.signal.aborted) return r();
      const t = setTimeout(done, o.everyMs ?? HOUSEKEEP_MS);
      function done() {
        clearTimeout(t);
        o.signal.removeEventListener('abort', done);
        r();
      }
      o.signal.addEventListener('abort', done, { once: true });
    });
  }
}
