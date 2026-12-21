// @state file-cache | Machine generation and path | File change, disconnect or replacement | Revalidate on reconnect and fetch again on replacement | Evict idle entries and abort a load after its last reader leaves | Machine file version
// @state-input media | A new file generation retires shared reads
// @state-input machine-list | Connection changes require revalidation
import { within } from '@workspace/client-core/paths';
import { fileRead } from './reads';
import type { PluginContext } from '@host/services';
import { workingCopies } from '@host/documents';
import { fileGeneration, onFileScopeChange } from '@host/mediaCache';
import { useStore } from '@host/windowState';
import type { Loaded, Version } from './EditorPane';

export interface CachedFile {
  text: string;
  version: Version;
  /** Epoch ms when this text/version was last fetched, saved or stat-verified. */
  verifiedAt: number;
}

export const MAX_CACHED_FILES = 64;
export const MAX_CACHED_BYTES = 32 << 20;

const ready = (m: string) => useStore.getState().machines[m]?.status === 'ready';
const connection = (m: string) => ({ m, generation: fileGeneration(m), ready: ready(m) });
type Connection = ReturnType<typeof connection>;

// A reconnect to the same machine permits revalidation. A new target or
// window session cannot inherit even a temporarily displayed copy.
function change(c: Connection) {
  if (c.generation !== fileGeneration(c.m)) return 'replace';
  if (c.ready !== ready(c.m)) return 'revalidate';
}

function watchConnections(refresh: () => void) {
  const scope = onFileScopeChange(refresh);
  const status = useStore.subscribe((next, prev) => {
    if (next.machines !== prev.machines) refresh();
  });
  return () => {
    scope();
    status();
  };
}

export function observeFileConnection(m: string, changed: () => void) {
  let current = connection(m);
  return watchConnections(() => {
    if (!change(current)) return;
    current = connection(m);
    changed();
  });
}

interface Entry extends CachedFile {
  connection: Connection;
  bytes: number;
}

const cache = new Map<string, Entry>();
interface ColdLoad {
  owner: AbortController;
  off: () => void;
  promise: Promise<Loaded>;
  refs: number;
}

const inflight = new Map<string, ColdLoad>();
let totalBytes = 0;

const cacheKey = (m: string, path: string) => `${fileGeneration(m)}\n${m}\n${path}`;

// A machine transition retires the entire request, including its refcount.
// Reconnecting panes must never join the old fetch or release its successor.
export function startFileCache(ctx: Pick<PluginContext, 'onDeactivate'>) {
  ctx.onDeactivate(resetFileCache);
  ctx.onDeactivate(
    watchConnections(() => {
      for (const [key, entry] of cache) {
        const reason = change(entry.connection);
        if (reason === 'replace') evictOne(key);
        else if (reason === 'revalidate') {
          entry.connection = connection(entry.connection.m);
          entry.verifiedAt = 0;
        }
      }
    }),
  );

  // Keep cached working-tree files synchronized when another subsystem (e.g. Git
  // staged index writeback) updates or merges a file on disk.
  ctx.onDeactivate(
    workingCopies.onExternalFileSync((ev) => {
      if (ev.kind === 'written') {
        const hasBom = ev.text.startsWith('\ufeff');
        const cleanText = hasBom ? ev.text.slice(1) : ev.text;
        const bom = ev.stat.bom ?? hasBom;
        putCachedFile(ev.m, ev.path, cleanText, { size: ev.stat.size, mtime: ev.stat.mtime, stamp: ev.stat.stamp, bom }, Date.now());
      } else {
        // Replacing or moving a directory invalidates every file beneath
        // it, including reads still in progress for the old contents.
        const prefix = cacheKey(ev.m, '');
        const affected = (key: string) => key.startsWith(prefix) && within(key.slice(prefix.length), ev.path);
        for (const key of cache.keys()) if (affected(key)) evictOne(key);
        for (const [key, entry] of inflight) if (affected(key)) retire(key, entry);
      }
    }),
  );
}

function evictOne(key: string) {
  const e = cache.get(key);
  if (!e) return;
  totalBytes -= e.bytes;
  cache.delete(key);
}

/** Returns a cached file (refreshing its LRU order), or undefined. */
export function getCachedFile(m: string, path: string): CachedFile | undefined {
  const k = cacheKey(m, path);
  const e = cache.get(k);
  if (!e) return undefined;
  cache.delete(k);
  cache.set(k, e);
  return e;
}

/** Stores or updates a file in the cache, evicting the oldest entries if over budget. */
export function putCachedFile(m: string, path: string, text: string, version: Version, verifiedAt = Date.now()) {
  const k = cacheKey(m, path);
  evictOne(k);
  const bytes = text.length * 2;
  if (bytes > MAX_CACHED_BYTES) return;
  cache.set(k, { connection: connection(m), text, version, verifiedAt, bytes });
  totalBytes += bytes;
  while (cache.size > MAX_CACHED_FILES || totalBytes > MAX_CACHED_BYTES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined || oldest === k) break;
    evictOne(oldest);
  }
}

/** Updates a cached file's verification timestamp after a matching stat check. */
export function touchCachedFile(m: string, path: string, verifiedAt = Date.now()) {
  const e = cache.get(cacheKey(m, path));
  if (e) e.verifiedAt = verifiedAt;
}

/** Removes one file from the cache (e.g. deleted or replaced with binary). */
export function dropCachedFile(m: string, path: string) {
  evictOne(cacheKey(m, path));
}

function retire(key: string, entry: ColdLoad) {
  if (inflight.get(key) !== entry) return;
  inflight.delete(key);
  entry.off();
  entry.owner.abort();
}

/** Keep the signal live through consumption. Each pane releases its claim
 * after applying a result or leaving, whichever comes first. */
export function acquireColdLoad(m: string, path: string, load: (signal: AbortSignal) => Promise<Loaded>) {
  const key = cacheKey(m, path);
  let pending = inflight.get(key);
  if (!pending) {
    const owner = new AbortController();
    const entry: ColdLoad = {
      owner,
      off: observeFileConnection(m, () => retire(key, entry)),
      refs: 0,
      promise: Promise.resolve().then(() => fileRead('editor', owner.signal, () => load(owner.signal))),
    };
    inflight.set(key, entry);
    pending = entry;
  }
  const current = pending;
  current.refs++;
  let released = false;
  return {
    promise: current.promise,
    signal: current.owner.signal,
    release() {
      if (released) return;
      released = true;
      if (--current.refs === 0) retire(key, current);
    },
  };
}

/** Cached bytes belong to the activation. Dirty models belong to workingCopies. */
export function resetFileCache() {
  cache.clear();
  totalBytes = 0;
  for (const [key, entry] of [...inflight]) retire(key, entry);
}
