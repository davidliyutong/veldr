import { within } from '@workspace/client-core/paths';
import { documentOf, workingCopies, fileCopyUri, normalizePosix, workingCopyState, type WorkingCopy } from '@host/documents';
import * as L from '@host/layout';
import { terms } from '@host/terminals';
import { paneView } from '@host/registry';
import { FILES_PLUGIN, COMPARE_VIEW, EDITOR_VIEW } from './view';

// The disk move succeeded, but a newer destination draft can prevent
// this copy from following it. Only that binding loses its save target.
const displaced = workingCopyState<{ uri: string; baseline: WorkingCopy['fileVersion'] }>();
export function lostSaveTarget(copy: WorkingCopy) {
  const prior = displaced.get(copy);
  return prior?.uri === copy.uri && prior.baseline === copy.fileVersion;
}

/** Only the working tree moves. The index keeps its original entry. */
export function moveFileCopies(m: string, from: string, to: string) {
  const root = normalizePosix(from);
  workingCopies.notifyExternalFileSync({ kind: 'changed', m, path: root });
  workingCopies.markUnavailable(m, root);
  for (const copy of workingCopies.filesUnder(m, [root])) {
    const path = normalizePosix(to) + copy.path.slice(root.length);
    const moved = workingCopies.relocate(copy, fileCopyUri(m, path), path);
    displaced.set(copy, moved ? undefined : { uri: copy.uri, baseline: copy.fileVersion });
  }
}

function afterMoves(pairs: ReadonlyArray<readonly [string, string]>, path: string): string {
  let p = path;
  for (const [from, to] of pairs) if (within(p, from)) p = to + p.slice(from.length);
  return p;
}

/** The operation's snapshot limits both the local binding and the shared edit.
 * No path history is consulted when an unrelated editor opens later. */
export function followMove(m: string, pairs: ReadonlyArray<readonly [string, string]>, before: L.Layout | undefined) {
  if (!pairs.length) return;
  for (const [from, to] of pairs) moveFileCopies(m, from, to);
  if (!before) return;
  const edits = new Map<string, { from: string; fields: Record<string, unknown> }>();
  const current = terms.presented(m);
  const initial = new Map(L.layoutViews(before).map(({ key, view }) => [key, view]));
  // The shared key may have moved to another window while the machine
  // was busy. Resolve each current presentation against the snapshot,
  // including the one that now holds the original document locally.
  for (const { key, view } of current ? L.layoutViews(current) : []) {
    const original = initial.get(key) ?? (L.isHeld(key) ? initial.get(L.viewKey(view.id)) : undefined);
    if (!original || original.plugin !== view.plugin || original.kind !== view.kind || original.path !== view.path) continue;
    const uri = documentOf(m, view);
    if (!uri?.startsWith('file://') || uri !== documentOf(m, original)) continue;
    const path = uri.slice(uri.indexOf('/', 7));
    const to = afterMoves(pairs, path);
    if (path === to || workingCopies.isDirty(uri)) continue;
    const fields =
      view.plugin === FILES_PLUGIN && view.kind === EDITOR_VIEW
        ? { path: to }
        : (paneView(view.plugin, view.kind, m).def?.moved?.(view, to, (p) => afterMoves(pairs, p)) ?? {
            plugin: FILES_PLUGIN,
            kind: EDITOR_VIEW,
            path: to,
            preview: false,
          });
    terms.followDocument(m, key, uri, fileCopyUri(m, to), fields);
    if (!L.isHeld(key)) edits.set(key, { from: uri, fields });
  }
  const changed = terms.mutate(m, (l) => {
    let next = l;
    for (const [key, edit] of edits) {
      const v = L.findLeaf(l, key);
      if (!v || !L.isPluginLeaf(v)) continue;
      if (documentOf(m, v.view) === edit.from) next = L.retargetView(next, key, edit.fields);
    }
    for (const ws of l.workspaces)
      for (const tab of ws.tabs)
        for (const leaf of L.leavesOf(tab.root)) {
          const original = L.findLeaf(before, L.paneKey(leaf)!);
          if (!original) continue;
          if (
            L.isPluginLeaf(leaf) &&
            (!L.isPluginLeaf(original) ||
              original.view.path !== leaf.view.path ||
              original.view.left !== leaf.view.left ||
              original.view.right !== leaf.view.right)
          )
            continue;
          if (L.isPreviewLeaf(leaf) && (!L.isPreviewLeaf(original) || original.preview.path !== leaf.preview.path)) continue;
          if (L.isPluginLeaf(leaf) && leaf.view.kind === EDITOR_VIEW) {
            continue;
          } else if (L.isPluginLeaf(leaf) && leaf.view.plugin === FILES_PLUGIN && leaf.view.kind === COMPARE_VIEW) {
            // Two files compared: each side goes with its file.
            const sides: Record<string, string> = {};
            for (const k of ['left', 'right'] as const) {
              const path = leaf.view[k];
              const to = typeof path === 'string' && path ? afterMoves(pairs, path) : undefined;
              if (to && to !== path) sides[k] = to;
            }
            if (Object.keys(sides).length) next = L.setViewFields(next, L.viewKey(leaf.view.id), sides);
          } else if (
            // A SQLite file's pane of the database viewer: {source: 'sqlite',
            // path} (plugins/databases/view.ts, which no plugin imports).
            L.isPluginLeaf(leaf) &&
            leaf.view.plugin === 'databases' &&
            leaf.view.source === 'sqlite' &&
            typeof leaf.view.path === 'string' &&
            leaf.view.path
          ) {
            const path = leaf.view.path;
            const to = afterMoves(pairs, path);
            if (to !== path)
              next = L.setViewFields(next, L.viewKey(leaf.view.id), {
                path: to,
              });
          } else if (L.isPreviewLeaf(leaf)) {
            const to = afterMoves(pairs, leaf.preview.path);
            if (to !== leaf.preview.path) next = L.setPreviewPath(next, L.previewKey(leaf.preview.id), to);
          }
        }
    return next;
  });
  terms.refreshDisplay(m);
  if (changed) {
    const session = terms.layoutSession(m);
    void terms.whenLayoutCommitted(m).then(() => {
      if (session && terms.layoutSession(m) === session) terms.refreshDisplay(m);
    });
  }
}
