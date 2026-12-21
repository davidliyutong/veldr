import { resolve } from 'node:path';
import type { Stats } from 'node:fs';
import { Fail } from '#shared/lib/fail.ts';
import { waitForResult } from '#shared/lib/wait.ts';

export function artifactBusy(path: string) {
  return activePaths.has(pathKey(path));
}

export function sameArtifact(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino && a.ctimeMs === b.ctimeMs && a.mtimeMs === b.mtimeMs && a.size === b.size;
}

// The destination, partial and metadata share one lifetime. A retry may start as
// soon as the UI acknowledges cancellation, before the old writer closes.
// Only operations on this path wait. A sweep skips work already in use.
const activePaths = new Map<string, Promise<void>>();
function pathKey(path: string) {
  const absolute = resolve(path);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

export async function withArtifactPaths<T>(paths: string[], signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
  const keys = paths.map(pathKey);
  if (new Set(keys).size !== keys.length) throw new Fail('io', 500, 'Overlapping artifact paths');
  for (;;) {
    signal?.throwIfAborted();
    // Claim every path together so overlapping transfers never hold one
    // lock while waiting on another.
    const pending = keys.map((key) => activePaths.get(key)).find(Boolean);
    if (!pending) break;
    await waitForResult(pending, signal);
  }
  const { promise: done, resolve: release } = Promise.withResolvers<void>();
  for (const key of keys) activePaths.set(key, done);
  try {
    return await work();
  } finally {
    for (const key of keys) activePaths.delete(key);
    release();
  }
}
