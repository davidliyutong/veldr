import { MAX_PUSHED } from '../shared/contract.ts';
import { PathWatches, type WatchOptions } from '../../../backend/kernel/pathWatches.ts';
import { MAX_WATCH, MAX_WATCH_PATH, WatchError, watchEvent, type Entry, type WatchEvent } from '../protocol.ts';

type Refusal = (typeof WatchError)[keyof typeof WatchError] | 'denied' | 'offline';
export type WatchMessage =
  | { t: 'watch'; path: string; state: 'watching' | Refusal }
  | { t: 'change'; path: string; exists: boolean; size: number; mtime: number; stamp?: string; rev?: number };

const change = (e: WatchEvent): WatchMessage => ({
  t: 'change',
  path: e.path,
  exists: e.exists,
  size: e.size,
  mtime: e.mtime,
  ...(e.stamp ? { stamp: e.stamp } : {}),
  ...(e.rev !== undefined ? { rev: e.rev } : {}),
});

export class FileWatches extends PathWatches<WatchMessage> {
  constructor(options: WatchOptions) {
    super(options, {
      maxPerPage: MAX_PUSHED,
      maxPerMachine: MAX_WATCH,
      maxPath: MAX_WATCH_PATH,
      status: (path, state) => ({ t: 'watch', path, state }),
      decode(raw) {
        const parsed = watchEvent.safeParse(raw);
        if (!parsed.success) return;
        const ev = parsed.data;
        if (ev.error === WatchError.Unsupported || ev.error === WatchError.Limit)
          return { path: ev.path, kind: 'refused', message: { t: 'watch', path: ev.path, state: ev.error } };
        // A failed stat still confirms the watch but cannot replace the last good stat.
        return { path: ev.path, kind: 'watching', change: ev.error ? undefined : change(ev) };
      },
    });
  }

  /** Re-stat the changed paths and their parents only while the node cannot watch them. */
  nudgeUnwatched(id: string, paths: readonly string[], stat: (paths: string[]) => Promise<readonly Entry[]>) {
    const targets = new Map<string, NonNullable<ReturnType<typeof this.unwatched>>>();
    const add = (path: string) => {
      const target = this.unwatched(id, path);
      if (target) targets.set(path, target);
    };
    for (const raw of paths) {
      if (!raw) continue;
      const path = raw.replace(/\/+$/, '') || '/';
      add(path);
      add(path.slice(0, Math.max(0, path.lastIndexOf('/'))) || '/');
    }
    if (!targets.size) return;
    void stat([...targets.keys()])
      .then((entries) => {
        for (const e of entries) {
          const target = targets.get(e.path);
          if (e.error || !target) continue;
          const last = target.last;
          const rev = last?.t === 'change' ? (last.rev ?? 0) : 0;
          target.publish(change(e.is_dir ? { ...e, rev: rev + 1 } : e));
        }
      })
      .catch(() => {});
  }
}
