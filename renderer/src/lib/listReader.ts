// Window-wide counters have fixed cardinality. Never retain a key, context,
// reader, error or response on behalf of a diagnostic snapshot.
function counters() {
  return {
    pending: 0,
    queued: 0,
    draining: 0,
    started: 0,
    joined: 0,
    refreshed: 0,
    replaced: 0,
    reset: 0,
    discarded: 0,
    fulfilled: 0,
    failed: 0,
    lastFulfilled: undefined as number | undefined,
  };
}

const keyed = counters();
const lists = counters();
const snapshots = counters();

export function readResources() {
  const now = performance.now();
  function snapshot({ lastFulfilled, ...counts }: ReturnType<typeof counters>) {
    return { ...counts, lastFulfilledAgoMs: lastFulfilled === undefined ? null : Math.max(0, Math.round(now - lastFulfilled)) };
  }
  return { keyed: snapshot(keyed), lists: snapshot(lists), snapshots: snapshot(snapshots) };
}

// One owner per store. Keys name independently replaceable results, not
// transport URLs. Completed reads leave no keys, responses or controllers.
export function readOwner<C, T>(
  read: (context: C, signal: AbortSignal) => Promise<T>,
  commit: (value: T, context: C) => void,
  failed: (error: unknown, context: C) => void,
) {
  return createReader(keyed, read, commit, failed);
}

// A push or local answer received during the read wins for that ID.
// A changed ID absent from the live store has already been removed.
export function reconcileSnapshot<T>(
  rows: readonly (readonly [string, T])[],
  current: Readonly<Record<string, T>>,
  changed: ReadonlySet<string>,
): Record<string, T> {
  if (!changed.size) return Object.fromEntries(rows);
  return Object.fromEntries([...rows.filter(([id]) => !changed.has(id)), ...Object.entries(current).filter(([id]) => changed.has(id))]);
}

function createReader<C, T>(
  counts: ReturnType<typeof counters>,
  read: (context: C, signal: AbortSignal) => Promise<T>,
  commit: (value: T, context: C) => void,
  failed: (error: unknown, context: C) => void,
) {
  type Flight = { context: C; owed: boolean; done: Promise<T | undefined>; cancel: () => void };
  const active = new Map<string, Flight>();

  // Lightweight stores may read before first activation. Once attached to
  // the host, deactivation also closes admission until the next activation.
  let lifetime: AbortSignal | undefined;
  let detach: (() => void) | undefined;
  function bind(signal: AbortSignal, stopped: () => void) {
    if (lifetime === signal) return;
    detach?.();
    const replacing = !!lifetime;
    lifetime = signal;
    const end = () => {
      if (lifetime !== signal) return;
      reset();
      if (lifetime === signal) stopped();
    };
    detach = () => signal.removeEventListener('abort', end);
    if (signal.aborted) end();
    else {
      signal.addEventListener('abort', end, { once: true });
      if (replacing) reset();
    }
  }
  const enabled = () => !lifetime?.aborted;
  // Callers that start a side effect from a read must check again after
  // awaiting it. The activation can change between publication and use.
  function capture() {
    const started = lifetime;
    return () => started === lifetime && enabled();
  }

  // Join an identical read, request one trailing revalidation of that same
  // resource, or supersede it immediately with a different source or query.
  function load(key: string, context: C, mode: 'join' | 'refresh' | 'replace'): Promise<T | undefined> {
    if (!enabled()) return Promise.resolve(undefined);
    const previous = active.get(key);
    if (previous && mode !== 'replace') {
      if (mode === 'refresh' && !previous.owed) {
        previous.owed = true;
        counts.queued++;
      } else counts.joined++;
      return previous.done;
    }
    const controller = new AbortController();
    let resolve!: (value: T | undefined) => void;
    let reject!: (error: unknown) => void;
    const done = new Promise<T | undefined>((accept, fail) => {
      resolve = accept;
      reject = fail;
    });
    let reading = false;
    function unlink() {
      counts.pending--;
      if (flight.owed) counts.queued--;
    }
    const flight: Flight = {
      context,
      owed: false,
      done,
      cancel() {
        unlink();
        if (reading) counts.draining++;
        resolve(undefined);
        controller.abort();
      },
    };
    // Publish the real promise before callbacks can synchronously re-enter.
    active.set(key, flight);
    counts.pending++;
    if (previous) {
      counts.replaced++;
      previous.cancel();
    }
    async function run() {
      try {
        while (active.get(key) === flight) {
          if (flight.owed) {
            flight.owed = false;
            counts.queued--;
            counts.refreshed++;
          }
          counts.started++;
          reading = true;
          let result: { value: T } | { error: unknown };
          try {
            result = { value: await read(context, controller.signal) };
          } catch (error) {
            result = { error };
          } finally {
            reading = false;
            if (controller.signal.aborted) counts.draining--;
          }
          if (active.get(key) !== flight || flight.owed) {
            counts.discarded++;
            continue;
          }
          // Either publication can synchronously request a refresh, replace
          // this owner or clear the store. Recheck before settling waiters.
          if ('error' in result) {
            counts.failed++;
            failed(result.error, context);
          } else {
            counts.fulfilled++;
            counts.lastFulfilled = performance.now();
            commit(result.value, context);
          }
          if (active.get(key) !== flight) return;
          if (flight.owed) continue;
          if ('error' in result) throw result.error;
          return result.value;
        }
      } finally {
        if (active.get(key) === flight) {
          active.delete(key);
          unlink();
        }
      }
    }
    void run().then(resolve, reject);
    return done;
  }

  // Detach the entire selected set before abort listeners can start new work.
  function reset(matches: (context: C) => boolean = () => true) {
    const removed: Flight[] = [];
    for (const [key, flight] of active) {
      if (!matches(flight.context)) continue;
      active.delete(key);
      removed.push(flight);
    }
    counts.reset += removed.length;
    for (const flight of removed) flight.cancel();
    return removed.length > 0;
  }
  return { load, reset, bind, enabled, capture, current: (key: string) => active.get(key)?.context };
}

export function listReader<T>(read: (signal: AbortSignal) => Promise<T>, commit: (value: T) => void, failed: (error: unknown) => void) {
  const owner = createReader(lists, (_: undefined, signal) => read(signal), commit, failed);
  return {
    load: (fresh = false) => owner.load('', undefined, fresh ? 'refresh' : 'join'),
    reset: () => owner.reset(),
    bind: owner.bind,
    enabled: owner.enabled,
    capture: owner.capture,
  };
}

// Bootstrap signals completion to the startup coordinator. A replacement
// settles the old wait even if its transport ignores the abort. Loaders
// check the signal before changing their stores.
export function latestLoad(load: (signal: AbortSignal) => Promise<boolean>) {
  const owner = createReader<void, boolean>(
    snapshots,
    (_, signal) => load(signal),
    () => {},
    () => {},
  );
  return async () => (await owner.load('snapshot', undefined, 'replace')) ?? false;
}
