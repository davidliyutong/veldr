// The explorer's Properties (docs/features/28-file-explorer.md): the state
// of each selected path and, walked below the folders among them, how many
// files, folders, links and other entries there are and how many bytes
// they hold. Read-only and bounded:
//
//   - it never follows a link: a link counts as one, with its own size, also
//     a selected one;
//   - it stays on the file system of the path it started from, as du -x
//     does: a folder mounted below is counted, not entered (skipped), so a
//     network mount or /proc is not walked, unless that folder is selected
//     too, when it is walked on its own file system wherever it is reached;
//   - it enters a folder once however it is reached (device and inode: a
//     bind mount of a folder inside itself, a folder selected twice, a path
//     selected with its folder), counts a selected path below a selected
//     folder once, and counts the bytes of a file with several hard links
//     once;
//   - it reads a folder's names a batch at a time (#machine/sys/dirnames.ts)
//     and no more of them than its entries left, so a folder of millions of
//     names is not held;
//   - it stops after maxEntries entries or timeoutMs, or when the hub stops
//     waiting, answering what it counted then with partial set: the totals
//     are at least these. Once stopped it starts no call. A call that does
//     not return (a dead mount) holds a thread, of the pool for an lstat or
//     a folder's open, of the reader for its names, not the walk, which
//     answers in time without it; Pending counts the calls until they
//     return, for the walks' bound (machine.ts) to include them.
import type { Stats } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { posix } from 'node:path';
import { Pending } from '../../../backend/shared/lib/wait.ts';
import { errCode } from '../../../backend/machine/guard.ts';
import { measureDiskUsage } from '../../../backend/machine/io.ts';
import { closeFolder, DirNames, openFolder, type Folder } from '../../../backend/machine/sys/dirnames.ts';
import type { Usage, UsageItem } from '../protocol.ts';

/** Bounds the entries one walk looks at. */
export const USAGE_MAX_ENTRIES = 200_000;
/** Bounds how long one walk runs. */
export const USAGE_TIMEOUT_MS = 10_000;
/** The names of a folder read together, and the entries of them looked at
 * together. */
const READ = 256;
const BATCH = 32;

export type { Folder };

export interface UsageOptions {
  /** Absolute and clean (the guard's expansion). */
  paths: readonly string[];
  /** Ends when the hub stops waiting. */
  signal: AbortSignal;
  maxEntries?: number;
  timeoutMs?: number;
  /** Counts the calls the walk starts until they return (default: its own). */
  pending?: Pending;
  /** The system calls (tests replace them); a folder's names come in
   * batches (default: a DirNames of the walk's own, ended with it). */
  lstat?: (p: string) => Promise<Stats>;
  opendir?: (p: string) => Promise<Folder>;
}

/** The walk stopped: partial says why. */
class Stopped extends Error {}

/** The bytes allocated for st. */
const allocated = (st: Stats): number => (Number.isFinite(st.blocks) ? st.blocks * 512 : 0);

const idOf = (st: Stats): string => `${st.dev}:${st.ino}`;

function itemOf(p: string, st: Stats): UsageItem {
  return {
    path: p,
    exists: true,
    ...(st.isDirectory() ? { is_dir: true } : {}),
    ...(st.isSymbolicLink() ? { is_link: true } : {}),
    size: st.size,
    mtime: Math.floor(st.mtimeMs),
    mode: st.mode & 0o7777,
  };
}

/** What paths hold, themselves included (protocol.ts usage). */
export async function measure(o: UsageOptions): Promise<Usage> {
  const pending = o.pending ?? new Pending();
  const max = Math.max(1, o.maxEntries ?? USAGE_MAX_ENTRIES);
  const timeoutMs = o.timeoutMs ?? USAGE_TIMEOUT_MS;
  if (!o.lstat && !o.opendir) {
    const req = measureDiskUsage({ paths: [...o.paths], maxEntries: max, timeoutMs, signal: o.signal });
    void pending.track(req);
    const res = await req;
    const items: UsageItem[] = res.items.map((it) => ({
      path: it.path,
      exists: it.exists,
      ...(it.isDir ? { is_dir: true } : {}),
      ...(it.isLink ? { is_link: true } : {}),
      size: it.size,
      mtime: it.mtime,
      ...(it.mode !== undefined ? { mode: it.mode } : {}),
      ...(it.error !== undefined ? { error: it.error } : {}),
    }));
    return {
      items,
      files: res.files,
      dirs: res.dirs,
      links: res.links,
      others: res.others,
      size: res.size,
      disk: res.disk,
      skipped: res.skipped,
      unreadable: res.unreadable,
      ...(res.partial !== undefined ? { partial: res.partial } : {}),
    };
  }
  const ls = o.lstat ?? ((p: string) => lstat(p));
  let reader: DirNames | undefined;
  const opendir = o.opendir ?? ((p: string) => (reader ??= new DirNames()).open(p));
  const timeout = AbortSignal.timeout(timeoutMs);
  const stop = AbortSignal.any([o.signal, timeout]);
  const u: Usage = { items: [], files: 0, dirs: 0, links: 0, others: 0, size: 0, disk: 0, skipped: 0, unreadable: 0 };
  /** Folders counted, and files with several links whose bytes are. */
  const dirsSeen = new Set<string>();
  const filesSeen = new Set<string>();
  let entries = 0;

  const halt = (why: string): never => {
    u.partial ??= why;
    throw new Stopped(why);
  };
  const stopped = () => halt(o.signal.aborted ? 'cancelled' : 'time');
  /** Starts a call, none once the walk stopped, counted until it returns;
   * waits for it as long as the walk lasts. */
  const call = <T>(start: () => Promise<T>): Promise<T> => {
    if (stop.aborted) stopped();
    return pending.run(start, stop);
  };

  /** Counts an entry; true for a folder to enter: one on the file system
   * dev, or one selected. */
  const count = (st: Stats, dev: number, selected: boolean): boolean => {
    if (st.isDirectory()) {
      const id = idOf(st);
      if (dirsSeen.has(id)) return false;
      dirsSeen.add(id);
      u.dirs++;
      u.disk += allocated(st);
      if (st.dev !== dev && !selected) {
        u.skipped++;
        return false;
      }
      return true;
    }
    if (st.isFile() && st.nlink > 1) {
      const id = idOf(st);
      if (filesSeen.has(id)) {
        u.files++;
        return false;
      }
      filesSeen.add(id);
    }
    if (st.isFile()) u.files++;
    else if (st.isSymbolicLink()) u.links++;
    else {
      u.others++;
      return false;
    }
    u.size += st.size;
    u.disk += allocated(st);
    return false;
  };

  const paths = [...new Set(o.paths)];
  const tops: Array<{ path: string; st: Stats }> = [];
  const byPath = new Map<string, UsageItem>();
  for (const p of paths) {
    try {
      const st = await call(() => ls(p));
      byPath.set(p, itemOf(p, st));
      tops.push({ path: p, st });
    } catch (e) {
      const code = errCode(e);
      const error = stop.aborted
        ? o.signal.aborted
          ? 'cancelled'
          : 'timeout'
        : code === 'EACCES' || code === 'EPERM'
          ? 'denied'
          : 'failed';
      const gone = !stop.aborted && (code === 'ENOENT' || code === 'ENOTDIR');
      byPath.set(p, { path: p, exists: false, size: 0, mtime: 0, ...(gone ? {} : { error }) });
      if (stop.aborted) u.partial ??= o.signal.aborted ? 'cancelled' : 'time';
    }
  }
  u.items = o.paths.map((p) => byPath.get(p)!);

  // The selected folders, entered wherever a walk reaches them (a mount
  // selected with the folder it is in); the selected paths of other kinds,
  // counted once whether a walk reaches them or they come first (by name:
  // two hard links of a file are two files).
  const selectedDirs = new Set(tops.filter((t) => t.st.isDirectory()).map((t) => idOf(t.st)));
  const others = new Set(tops.filter((t) => !t.st.isDirectory()).map((t) => t.path));
  const othersCounted = new Set<string>();

  /** Walks below dir, depth first, each folder on the file system it is on. */
  const walk = async (dir: string, dev: number) => {
    const stack = [{ path: dir, dev }];
    while (stack.length) {
      const d = stack.pop()!;
      let f: Folder;
      try {
        f = await openFolder(pending, call, () => opendir(d.path));
      } catch (e) {
        if (e instanceof Stopped || stop.aborted) stopped();
        u.unreadable++;
        continue;
      }
      try {
        for (;;) {
          // At the bound one more name is asked for: with none left the
          // folder is complete.
          const names = await call(() => f.read(Math.max(1, Math.min(READ, max - entries))));
          if (!names) break;
          if (entries + names.length > max) halt('entries');
          for (let i = 0; i < names.length; i += BATCH) {
            const batch = names.slice(i, i + BATCH);
            const sts = await Promise.all(
              batch.map((n) =>
                call(() => ls(posix.join(d.path, n))).then(
                  (st) => st,
                  (e: unknown) => e as Error,
                ),
              ),
            );
            if (stop.aborted) stopped();
            for (let k = 0; k < batch.length; k++) {
              entries++;
              const st = sts[k];
              if (st instanceof Error) {
                // One removed meanwhile is not there to count.
                if (errCode(st) !== 'ENOENT') u.unreadable++;
                continue;
              }
              const p = posix.join(d.path, batch[k]);
              if (others.has(p)) {
                if (othersCounted.has(p)) continue;
                othersCounted.add(p);
              }
              if (count(st, d.dev, selectedDirs.has(idOf(st)))) stack.push({ path: p, dev: st.dev });
            }
          }
        }
      } catch (e) {
        if (e instanceof Stopped) throw e;
        if (stop.aborted) stopped();
        // A folder that fails midway keeps what was counted of it.
        u.unreadable++;
      } finally {
        closeFolder(f, pending);
      }
    }
  };

  try {
    for (const t of tops) {
      if (others.has(t.path)) {
        if (othersCounted.has(t.path)) continue;
        othersCounted.add(t.path);
      }
      if (count(t.st, t.st.dev, true)) await walk(t.path, t.st.dev);
    }
  } catch (e) {
    if (!(e instanceof Stopped)) throw e;
  } finally {
    // Its worker ends once a call it is in returns.
    if (reader) void pending.track(reader.end());
  }
  return u;
}
