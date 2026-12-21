import type { RemoteStat } from '@host/files';
import { fileGeneration, onFileScopeChange } from '@host/mediaCache';
import { shareResident } from '@host/resident';

/** The text or directory entries previews showed last, by machine and path
 * (at most KEPT_SHOWN), with the ETag the text was read with: a preview
 * shown again (a tab switch draws it afresh) shows them at once and asks
 * whether the file changed (If-None-Match: 304 keeps them), and one shown
 * while its file is gone keeps showing them, as an editor keeps a deleted
 * file's text, rather than an error. */
interface Shown {
  machine: string;
  generation: number;
  text?: string;
  etag?: string;
  dirEntries?: RemoteStat[];
}
const shownLast = new Map<string, Shown>();
export function lastShown(key: string, generation: number) {
  const last = shownLast.get(key);
  return last?.generation === generation ? last : undefined;
}
const KEPT_SHOWN = 32;
export function keepShown(key: string, shown?: Shown) {
  shownLast.delete(key);
  if (!shown) return;
  shownLast.set(key, shown);
  for (const k of shownLast.keys()) {
    if (shownLast.size <= KEPT_SHOWN) break;
    shownLast.delete(k);
  }
}

type Owner = { machine: string; generation: number };
const reads = new Map<AbortController, Owner>();
export function beginRead(machine: string, generation: number) {
  if (generation !== fileGeneration(machine)) return;
  const controller = new AbortController();
  reads.set(controller, { machine, generation });
  return {
    signal: controller.signal,
    release() {
      reads.delete(controller);
      controller.abort();
    },
  };
}

function retire(stale: (owner: Owner) => boolean) {
  for (const [key, entry] of shownLast) if (stale(entry)) shownLast.delete(key);
  for (const [controller, entry] of [...reads]) {
    if (!stale(entry)) continue;
    reads.delete(controller);
    controller.abort();
  }
}
export const installCache = shareResident((own) => {
  own(() => retire(() => true));
  own(onFileScopeChange(() => retire((owner) => fileGeneration(owner.machine) !== owner.generation)));
});
