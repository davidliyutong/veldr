// One directory reader per walk. Only names in the current batch and
// accepted directories awaiting their turn are retained.
import { constants } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { posix } from 'node:path';
import { Fail } from '#shared/lib/fail.ts';
import { Pending } from '#shared/lib/wait.ts';
import { closeFolder, DirNames, kindOf, nextChunk, openFolder, type TypedFolder } from './dirnames.ts';
import { openNoLinksAsync } from './fs.ts';
import { isIgnored, readGitignore, RuleLimit, Stopped, type Calls, type IgnoreRule } from './ignore.ts';

/** Files and search wait their turn in FIFO order. A walk can answer before
 * its last filesystem call returns, but that call still holds its place. */
export function walkQueue(capacity: number, waitMs: number, busyStatus: 429 | 503) {
  let running = 0;
  const waiting = new Set<() => void>();
  const release = () => {
    const next = waiting.values().next().value;
    if (next) next();
    else running--;
  };

  return async function run<T>(signal: AbortSignal, work: (pending: Pending) => Promise<T>): Promise<T> {
    if (signal.aborted) throw new Fail('cancelled', 400);
    if (running < capacity) running++;
    else {
      await new Promise<void>((resolve, reject) => {
        const finish = (error?: Fail) => {
          if (!waiting.delete(grant)) return;
          clearTimeout(timer);
          signal.removeEventListener('abort', cancel);
          if (error) reject(error);
          else resolve();
        };
        const grant = () => finish();
        const cancel = () => finish(new Fail('cancelled', 400));
        const timer = setTimeout(() => finish(new Fail('busy', busyStatus)), waitMs);
        waiting.add(grant);
        signal.addEventListener('abort', cancel, { once: true });
      });
    }
    const pending = new Pending();
    try {
      // A queued caller can leave between the grant and resuming here.
      if (signal.aborted) throw new Fail('cancelled', 400);
      const result = await work(pending);
      if (signal.aborted) throw new Fail('cancelled', 400);
      return result;
    } finally {
      if (pending.count) void pending.idle().then(release);
      else release();
    }
  };
}

export function walkCalls(signal: AbortSignal, expired: () => boolean, pending: Pending, inspect: Calls['lstat'] = lstat): Calls {
  const stopped = () => signal.aborted || expired();
  return {
    stopped,
    rulesLeft: 8192,
    ruleBytesLeft: 4 << 20,
    lstat: inspect,
    call: (start) => {
      if (stopped()) return Promise.reject(new Stopped());
      return pending.run(start, signal).catch((e: unknown) => {
        throw stopped() ? new Stopped() : e;
      });
    },
  };
}

export interface ProjectEntry {
  abs: string;
  rel: string;
  name: string;
  directory: boolean;
}

export interface WalkCounts {
  visited: number;
  directories: number;
}
interface ProjectWalk<T> {
  counts?: WalkCounts;
  dir: string;
  calls: Calls;
  pending: Pending;
  ignore: boolean;
  maxEntries: number;
  maxFiles?: number;
  /** The most folders that may wait for their turn. */
  maxWaiting?: number;
  opendir?: (p: string, follow: boolean) => Promise<TypedFolder>;
  initial: T;
  canonical?: boolean;
  enter?: (abs: string, rel: string, parent: T) => Promise<T>;
  accept: (entry: ProjectEntry) => boolean;
  defer?: (name: string) => boolean;
  visit: (entry: ProjectEntry, state: T) => boolean | Promise<boolean>;
  unreadable?: (rel: string) => void;
  skipped?: (reason: 'link' | 'ignored') => void;
}

export async function walkProject<T>(o: ProjectWalk<T>): Promise<'rules' | 'limit' | 'stopped' | 'done'> {
  const w = o.calls;
  let reader: DirNames | undefined;
  const open = o.opendir ?? ((path: string) => (reader ??= new DirNames()).open(path, false, true));
  type Item = { abs: string; rel: string; rules: IgnoreRule[]; state: T };
  const queue: (Item | undefined)[] = [];
  const deferred: (Item | undefined)[] = [];
  let entries = 0,
    files = 0;
  try {
    const root = o.opendir || o.canonical ? o.dir : await w.call(() => realpath(o.dir));
    queue.push({ abs: root, rel: '', rules: [], state: o.initial });
    let first = 0,
      second = 0;
    while (first < queue.length || second < deferred.length) {
      const list = first < queue.length ? queue : deferred;
      const index = list === queue ? first++ : second++;
      const cur = list[index]!;
      list[index] = undefined;
      let folder: TypedFolder;
      try {
        folder = await openFolder(o.pending, w.call, () => open(cur.abs, !cur.rel));
      } catch (e) {
        if (e instanceof Stopped) throw e;
        o.unreadable?.(cur.rel);
        continue;
      }
      try {
        if (w.stopped()) throw new Stopped();
        if (o.counts) o.counts.directories++;
        const local = o.ignore ? await readGitignore(cur.abs, cur.rel, w) : [];
        const rules = local.length ? [...cur.rules, ...local] : cur.rules;
        const state = o.enter ? await o.enter(cur.abs, cur.rel, cur.state) : cur.state;
        for (;;) {
          let batch;
          try {
            batch = await nextChunk((n) => w.call(() => folder.entries(n)), Math.min(4096, o.maxEntries - entries + 1));
          } catch (e) {
            if (e instanceof Stopped) throw e;
            o.unreadable?.(cur.rel);
            break;
          }
          if (!batch) break;
          for (const { name, kind: hint } of batch) {
            if (w.stopped()) return 'stopped';
            if (++entries > o.maxEntries) return 'limit';
            if (o.counts) o.counts.visited = entries;
            if (!name || name === '.' || name === '..' || name.includes('/')) continue;
            const rel = cur.rel ? cur.rel + '/' + name : name;
            const abs = posix.join(cur.abs, name);
            let kind = hint;
            if (kind === 'unknown') {
              try {
                kind = kindOf(await w.call(() => w.lstat(abs)));
              } catch (e) {
                if (e instanceof Stopped) throw e;
                o.unreadable?.(rel);
                continue;
              }
            }
            if (kind === 'link') {
              o.skipped?.('link');
              continue;
            }
            if (kind !== 'dir' && kind !== 'file') continue;
            const entry = { abs, rel, name, directory: kind === 'dir' };
            if (!o.accept(entry) || isIgnored(rel, name, entry.directory, rules)) {
              o.skipped?.('ignored');
              continue;
            }
            if (!entry.directory && ++files > (o.maxFiles ?? Infinity)) return 'limit';
            if (!(await o.visit(entry, state))) return 'done';
            if (!entry.directory) continue;
            if (queue.length - first + deferred.length - second >= (o.maxWaiting ?? Infinity)) return 'limit';
            (o.defer?.(name) ? deferred : queue).push({ abs, rel, rules, state });
          }
        }
      } finally {
        closeFolder(folder, o.pending);
      }
    }
    return 'done';
  } catch (e) {
    if (e instanceof RuleLimit) return 'rules';
    if (e instanceof Stopped) return 'stopped';
    throw e;
  } finally {
    if (reader) void o.pending.track(reader.end());
  }
}

export const READ_CHUNK = 64 << 10;
const SNIFF = 8 << 10;
export type ReadOutcome = 'text' | 'binary' | 'large' | 'unreadable' | 'link' | 'stop' | 'budget';

/** No chunk reaches the consumer until the binary prefix has been checked.
 * Keep the descriptor with the pending call even if its waiter leaves. */
export async function readProjectFile(
  path: string,
  w: Calls,
  buf: Buffer,
  max: number,
  budget: { left: number },
  consume: (chunk: Buffer) => boolean,
  skipHardlinks = false,
): Promise<ReadOutcome> {
  return w
    .call(async (): Promise<ReadOutcome> => {
      const f = await openNoLinksAsync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      try {
        if (w.stopped()) return 'stop';
        const st = await f.stat();
        if (!st.isFile()) return 'unreadable';
        if (skipHardlinks && st.nlink !== 1) return 'link';
        if (st.size > max) return 'large';
        if (st.size > budget.left) return 'budget';
        let total = 0;
        while (total < st.size) {
          let used = 0;
          do {
            if (w.stopped()) return 'stop';
            const { bytesRead } = await f.read(buf, used, Math.min(buf.length - used, st.size - total), total);
            if (!bytesRead) return 'unreadable';
            budget.left -= bytesRead;
            used += bytesRead;
            total += bytesRead;
          } while (used < Math.min(SNIFF, buf.length) && total < st.size && total === used);
          if (total === used && buf.subarray(0, Math.min(used, SNIFF)).includes(0)) return 'binary';
          if (w.stopped() || !consume(buf.subarray(0, used))) return 'stop';
        }
        return 'text';
      } finally {
        await f.close();
      }
    })
    .catch((e: unknown) => {
      if (e instanceof Stopped) throw e;
      return 'unreadable' as const;
    });
}
