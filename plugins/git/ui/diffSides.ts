import { mediaType } from '@host/mediaCache';
import { gitApi, type Blob, type StatusFile } from './api';
import type { DiffView } from './manifest';
import type { SideSpec, Sides } from './BinaryDiff';

export const EMPTY: Blob = { exists: false, text: '', size: 0 };
/** Matches backend MAX_BLOB (8 MiB): avoids downloading oversized worktree files when status already reports their size. */
const MAX_TEXT_BLOB_BYTES = 8 << 20;

/** Whether path is a non-text image or PDF rendered by BinaryDiff via /file or
 * /raw (SVG is excluded because text SVGs are compared as text in Monaco). */
function isBinaryMediaPath(path: string): boolean {
  const type = mediaType(path);
  return !!type && type !== 'image/svg+xml';
}

/** Where a diff's sides are read from: the index and the working tree
 * (nothing left of an untracked file), HEAD and the index, a commit's
 * parent and the commit, or two commits; the left side by the path it had
 * before a rename. */
export function sideSpecs(d: DiffView): { left?: SideSpec; right: SideSpec } {
  const left = d.orig ?? d.path;
  switch (d.mode) {
    case 'worktree':
      return { left: d.untracked ? undefined : { path: d.path, source: 'index' }, right: { path: d.path, source: 'worktree' } };
    case 'staged':
      return { left: { path: left, source: 'head' }, right: { path: d.path, source: 'index' } };
    case 'commit':
      return { left: { path: left, source: d.rev!, parent: d.parent ?? 1 }, right: { path: d.path, source: d.rev! } };
    default:
      return { left: { path: left, source: d.rev! }, right: { path: d.path, source: d.rev2! } };
  }
}

/** Both sides of a diff, with where they were read from. For known binary
 * images and PDFs in the working tree (or oversized non-media worktree files),
 * reuses size/mtime metadata from git status when available to avoid reading up
 * to 8 MiB through gitApi.blob. Optional `reuse` skips re-fetching unchanged
 * sides (e.g. working tree during hunk stage or HEAD during hunk unstage). */
export async function loadSides(
  m: string,
  d: DiffView,
  signal: AbortSignal,
  {
    statusFiles,
    reuse,
    maxBytes,
  }: {
    statusFiles?: readonly StatusFile[];
    reuse?: { left?: Blob; right?: Blob };
    maxBytes?: number;
  } = {},
): Promise<Sides> {
  signal.throwIfAborted();
  const specs = sideSpecs(d);
  const mediaPair = isBinaryMediaPath(specs.right.path) && (!specs.left || isBinaryMediaPath(specs.left.path));
  const worktreeMeta = (): Blob | undefined => {
    if (!statusFiles || specs.right.source !== 'worktree') return undefined;
    const f = statusFiles.find((x) => x.path === specs.right.path);
    if (!f || f.submodule) return undefined;
    if (mediaPair) {
      if (f.y === 'D') return EMPTY;
      if (f.y !== '.' && typeof f.size === 'number' && f.size > 0) {
        return { exists: true, binary: true, text: '', size: f.size, mtime: f.mtime, ...(f.stamp ? { stamp: f.stamp } : {}) };
      }
      return undefined;
    }
    if (f.y !== '.' && f.y !== 'D' && typeof f.size === 'number' && f.size > MAX_TEXT_BLOB_BYTES) {
      return { exists: true, tooLarge: true, text: '', size: f.size, mtime: f.mtime, ...(f.stamp ? { stamp: f.stamp } : {}) };
    }
    return undefined;
  };
  const read = (s: SideSpec) => gitApi.blob(m, d.repo, s.path, s.source, s.parent, signal, maxBytes);
  const [left, right] = await Promise.all([
    reuse?.left ?? (specs.left ? read(specs.left) : EMPTY),
    reuse?.right ?? worktreeMeta() ?? read(specs.right),
  ]);
  signal.throwIfAborted();
  if (d.mode === 'worktree' && specs.left && !left.exists && !(maxBytes && (right.binary || right.tooLarge || right.size > maxBytes))) {
    // A conflicted file has no entry of its own in the index: HEAD's.
    const head: SideSpec = { path: d.path, source: 'head' };
    return { left: await read(head), right, leftSpec: head, rightSpec: specs.right };
  }
  return { left, right, leftSpec: specs.left, rightSpec: specs.right };
}
