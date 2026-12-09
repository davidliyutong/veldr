// One action over several rows through an endpoint that takes one id: the
// calls run a few at a time, a failure of one does not stop the others,
// and the caller gets what was done and what failed to say so once (one
// confirmation before, one toast after; never one per row).

export interface BatchResult<T> {
  done: T[];
  failed: { item: T; error: unknown }[];
  /** Items not tried: the run stopped (stop) before them. */
  skipped: T[];
}

export interface BatchOptions {
  /** How many calls run at once (default 4; 1 keeps the items' order). */
  concurrency?: number;
  /** A failure after which nothing more is tried (a session that ended:
   * every other call would fail the same way). */
  stop?(error: unknown): boolean;
}

export async function runBatch<T>(items: readonly T[], op: (item: T) => Promise<unknown>, o: BatchOptions = {}): Promise<BatchResult<T>> {
  const out: BatchResult<T> = { done: [], failed: [], skipped: [] };
  const state = new Array<'done' | 'failed' | undefined>(items.length);
  const errors = new Map<number, unknown>();
  let next = 0;
  let stopped = false;
  const worker = async () => {
    while (!stopped && next < items.length) {
      const i = next++;
      try {
        await op(items[i]);
        state[i] = 'done';
      } catch (e) {
        state[i] = 'failed';
        errors.set(i, e);
        if (o.stop?.(e)) stopped = true;
      }
    }
  };
  const n = Math.max(1, Math.min(o.concurrency ?? 4, items.length));
  await Promise.all(Array.from({ length: n }, worker));
  // In the items' order, whatever order the calls ended in.
  items.forEach((item, i) => {
    if (state[i] === 'done') out.done.push(item);
    else if (state[i] === 'failed') out.failed.push({ item, error: errors.get(i) });
    else out.skipped.push(item);
  });
  return out;
}
