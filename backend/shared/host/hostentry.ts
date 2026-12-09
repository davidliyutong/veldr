// Finds this host's entry of a directory that holds one per host (a
// database <stem>-<host>.db, the directory hosts/<host>): the directory
// may be on a home several hosts share, so each host's entry carries what
// names the host.
//
// A new entry is named with the host's id (hostid.fileKey), which the
// host's name does not change. Releases before that named it with the
// host's key (hostid.key: its name and a hash of its machine id), and
// macOS changes a host's name with the network: a host that got another
// name opened a new, empty entry and lost sight of its state. So an
// entry is looked for before one is made (resolveHostEntry):
//
//   - the entries of this machine are the one of its id and those of its
//     keys under any name (hostid.ofThisMachine: the hash of its machine
//     id ends them), never another host's;
//   - none: the new name, <prefix><id><suffix>;
//   - one: that one, under the name it has (an entry in use is never
//     renamed: processes of an earlier release may hold it);
//   - several: the one written last (its newest modification time, the
//     write-ahead log's or node.log's included; of equals the first by
//     name), which is the one the host used last. The others stay as
//     they are: nothing merges them, nothing removes them (the pruning
//     of other hosts' entries skips this machine's), and whoever
//     resolves tells of them (HostEntry.others). A user who wants
//     another one stops the hub and moves the rest elsewhere.
//
// A host without a machine id (a container without /etc/machine-id) has
// only its name: its entry is that of its key, as before.
import * as fs from 'node:fs';
import { join } from 'node:path';
import * as hostid from './hostid.ts';

/** This host's entry of a directory. */
export interface HostEntry {
  /** The entry's path. */
  path: string;
  /** What names the host in it: the id, or the key of the entry adopted. */
  host: string;
  /** Whether the entry exists. */
  exists: boolean;
  /** The other entries of this machine there, left as they are (names). */
  others: string[];
}

/** Bounds the entries of a directory looked at. */
const MAX_DIR_ENTRIES = 4096;

export interface ResolveOptions {
  /** Entries that are not this entry's although their names match (the
   * hub databases of other instances), by what stands for the host. */
  skip?: (host: string, names: readonly string[]) => boolean;
  /** Files beside or in an entry whose modification time counts as the
   * entry's too, by what follows the entry's path ("-wal", "/node.log"). */
  stamps?: readonly string[];
  /** This machine (default: the one the process runs on); the tests'. */
  machine?: Machine;
}

/** What names a machine in its entries. */
export interface Machine {
  key: string;
  fileKey: string;
  suffix: string;
}

const thisMachine = (): Machine => ({ key: hostid.key(), fileKey: hostid.fileKey(), suffix: hostid.keySuffix() });

const cache = new Map<string, HostEntry>();

/** This host's entry <prefix><host><suffix> of dir (the header says which).
 * A process keeps what it found first: every part of it opens the same
 * entry until it ends. */
export function resolveHostEntry(dir: string, prefix: string, suffix: string, o: ResolveOptions = {}): HostEntry {
  if (o.machine) return resolve(dir, prefix, suffix, o);
  const k = dir + '\0' + prefix + '\0' + suffix;
  let e = cache.get(k);
  // An entry that did not exist is looked for again: another process may
  // have adopted or made one since.
  if (!e || !e.exists) {
    e = resolve(dir, prefix, suffix, o);
    cache.set(k, e);
  }
  return e;
}

/** Forgets what resolveHostEntry found (the tests'). */
export function forgetHostEntries(): void {
  cache.clear();
}

/** The entries resolveHostEntry found beside others of this machine. */
export function ambiguousHostEntries(): HostEntry[] {
  return [...cache.values()].filter((e) => e.others.length > 0);
}

/** The names of this machine's entries <prefix><host><suffix> in dir with
 * what stands for the host in each, sorted by name. */
export function machineEntries(dir: string, prefix: string, suffix: string, o: ResolveOptions = {}): Array<{ name: string; host: string }> {
  const m = o.machine ?? thisMachine();
  const names = readNames(dir);
  const out: Array<{ name: string; host: string }> = [];
  for (const n of names) {
    if (!n.startsWith(prefix) || !n.endsWith(suffix) || n.length <= prefix.length + suffix.length) continue;
    const host = n.slice(prefix.length, n.length - suffix.length);
    if (!hostid.ofMachine(host, m.key, m.fileKey, m.suffix)) continue;
    if (o.skip?.(host, names)) continue;
    out.push({ name: n, host });
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function resolve(dir: string, prefix: string, suffix: string, o: ResolveOptions): HostEntry {
  const m = o.machine ?? thisMachine();
  const found = machineEntries(dir, prefix, suffix, o);
  if (found.length === 0) return { path: join(dir, prefix + m.fileKey + suffix), host: m.fileKey, exists: false, others: [] };
  let best = found[0];
  let bestTime = written(join(dir, best.name), o.stamps);
  for (const f of found.slice(1)) {
    const t = written(join(dir, f.name), o.stamps);
    if (t > bestTime) [best, bestTime] = [f, t];
  }
  return {
    path: join(dir, best.name),
    host: best.host,
    exists: true,
    others: found.filter((f) => f !== best).map((f) => f.name),
  };
}

/** When the entry at p was written last (ms): its newest modification
 * time, its stamps' included; 0 when it cannot be read. */
function written(p: string, stamps: readonly string[] = []): number {
  let t = 0;
  for (const s of ['', ...stamps]) {
    try {
      t = Math.max(t, fs.lstatSync(p + s).mtimeMs);
    } catch {
      // absent
    }
  }
  return t;
}

/** The names of dir's entries, at most MAX_DIR_ENTRIES; none for a
 * directory that is not there. */
function readNames(dir: string): string[] {
  let d: fs.Dir;
  try {
    d = fs.opendirSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const names: string[] = [];
  try {
    while (names.length < MAX_DIR_ENTRIES) {
      const ent = d.readSync();
      if (!ent) break;
      names.push(ent.name);
    }
  } finally {
    d.closeSync();
  }
  return names;
}
