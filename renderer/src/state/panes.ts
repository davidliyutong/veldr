import * as L from '../core/layout';
import { paneKey } from '../core/paneKey';

/** Whether the keyboard was left where the user no longer sees it: with the
 * page itself, in an element gone from the page, or in a pane not on screen
 * (kept hidden while another tab, workspace or machine is shown, or under
 * the settings tab). A pane shown then takes it; a field, dialog or editor
 * on screen keeps it. */
export function keyboardLeftBehind(a: Element | null): boolean {
  if (!a || a === a.ownerDocument.body || a === a.ownerDocument.documentElement || !a.isConnected) return true;
  return !!a.closest('.pane.kept, .tab-panes[hidden]');
}

/** A pane with changes that are not saved (an editor): its file's name, and
 * how to save them (true once saved). */
export interface UnsavedGuard {
  name: string;
  save(): Promise<boolean>;
  /** Changes even when a dirty document stays dirty. */
  revision?(): number;
  /** Canonical resource URI (file://, git-index://, whiteboard://) shared across
   * panes displaying the same WorkingCopy, used to deduplicate prompts and skip
   * prompting when another open pane still holds the dirty buffer. */
  resource?: string;
  discard?(): void;
  unavailable?(): boolean;
  content?(): string;
}

type Lookup = (m: string, v: L.PluginView) => string | undefined;
let lookup: Lookup = () => undefined;
export function installDocumentLookup(fn: Lookup) {
  lookup = fn;
}
export function documentOf(m: string, view: L.PluginView) {
  return lookup(m, view);
}
let shown: (m: string) => L.Layout | undefined = () => undefined;
export function readPresentations(fn: typeof shown) {
  shown = fn;
}
const documents = new Map<string, LocatedGuard>();
export function documentGuard(uri: string) {
  return documents.get(uri)?.guard;
}
export function publishDraft(uri: string, draft?: LocatedGuard) {
  const before = documents.get(uri);
  if (draft) documents.set(uri, draft);
  else documents.delete(uri);
  if (before?.guard !== draft?.guard) changedDrafts();
}
export function draftPanes(m: string, uri: string) {
  const layout = shown(m);
  return layout
    ? L.layoutViews(layout)
        .filter(({ view }) => documentOf(m, view) === uri)
        .map((v) => v.key)
    : [];
}
const guards = new Map<string, LocatedGuard>();
let generation = 0;
export function unsavedVersion() {
  return generation;
}
export function changedDrafts() {
  generation++;
  for (const fn of unsavedListeners) fn();
}
const unsavedListeners = new Set<() => void>();

/** Returns the unsaved guard registered for (m, pane), if any. */
export function getUnsaved(m: string, pane: string): UnsavedGuard | undefined {
  const other = guards.get(paneKey(m, pane))?.guard;
  if (other) return other;
  const layout = shown(m);
  const leaf = layout && L.findLeaf(layout, pane);
  const uri = leaf && L.isPluginLeaf(leaf) && documentOf(m, leaf.view);
  return uri ? documentGuard(uri) : undefined;
}

/** Marks a pane as having unsaved changes (guard) or none (undefined). */
export function setUnsaved(m: string, pane: string, guard: UnsavedGuard | undefined) {
  const k = paneKey(m, pane);
  const prev = guards.get(k)?.guard;
  if (guard) guards.set(k, { m, pane, guard });
  else guards.delete(k);
  if (!!prev !== !!guard || prev?.resource !== guard?.resource) {
    for (const fn of unsavedListeners) fn();
  }
}

/** Calls fn when a pane gains or loses unsaved changes; returns a
 * function that stops it. */
export function onUnsavedChange(fn: () => void): () => void {
  unsavedListeners.add(fn);
  return () => unsavedListeners.delete(fn);
}

/** Every pane of the page with unsaved changes: its machine and key,
 * deduplicated by shared resource URI. */
export interface LocatedGuard {
  m: string;
  pane: string;
  guard: UnsavedGuard;
}

export function allUnsaved(): LocatedGuard[] {
  const seen = new Set<string>();
  const out: LocatedGuard[] = [];
  for (const [uri, draft] of documents) {
    out.push({ ...draft, pane: draftPanes(draft.m, uri)[0] ?? draft.pane });
    seen.add(uri);
  }
  for (const { m, pane, guard: g } of guards.values()) {
    if (g.resource) {
      if (seen.has(g.resource)) continue;
      seen.add(g.resource);
    }
    out.push({ guard: g, m, pane });
  }
  return out;
}

/** The panes of m among panes with unsaved changes. Panes sharing a resource
 * URI are deduplicated, and a resource still held by another open pane outside
 * `panes` is omitted since closing these panes will not lose its unsaved buffer. */
export function unsavedPanes(m: string, panes: readonly string[]): UnsavedGuard[] {
  const closing = new Set(panes.map((p) => paneKey(m, p)));
  const remainingResources = new Set<string>();
  for (const [k, { guard: g }] of guards) {
    if (!closing.has(k) && g.resource) remainingResources.add(g.resource);
  }
  for (const [uri, draft] of documents)
    if (draft.m === m && draftPanes(m, uri).some((p) => !closing.has(paneKey(m, p)))) remainingResources.add(uri);
  const seenResources = new Set<string>();
  const out: UnsavedGuard[] = [];
  for (const p of panes) {
    const g = getUnsaved(m, p);
    if (!g) continue;
    if (g.resource) {
      if (remainingResources.has(g.resource) || seenResources.has(g.resource)) continue;
      seenResources.add(g.resource);
    }
    out.push(g);
  }
  return out;
}

/** Whether any pane on the page has unsaved changes. */
export const anyUnsaved = () => guards.size > 0 || documents.size > 0;

// A confirmation covers these exact revisions. A successful save can
// remove entries. A new guard or another edit needs its own decision.
export function reviewUnsaved(initial: readonly UnsavedGuard[]) {
  const versions = new Map(initial.map((guard) => [guard, { uri: guard.resource, revision: guard.revision?.() }]));
  return (current: readonly UnsavedGuard[]) =>
    current.every((guard) => {
      const before = versions.get(guard);
      return before && before.uri === guard.resource && before.revision === guard.revision?.();
    });
}
