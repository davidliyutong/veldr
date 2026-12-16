// @state scratch-drafts | Browser, machine and scratch view id | edit, placement or save acknowledgement | open the next unplaced draft on its machine | discard only on explicit clear, confirmed removal or save | Local text and the active edit guard
// @state-input pane-retention | Only a synchronized layout confirms placement or removal
import { isPaneGone, paneRecords } from '@host/documents';
import { actions } from '@host/workspace';
import { confirmDialog, saveAsDialog } from '@workspace/ui/dialogState';
import { t } from '@host/i18n';
import { captureMachine, writeClaims } from '@host/writeContext';
import { allUnsaved, getUnsaved, setUnsaved } from '@host/panes';
import { useStore } from '@host/windowState';
import { terms } from '@host/terminals';
import * as L from '@host/layout';
import { ConflictError, errorText, filesApi } from './api';
import { EDITOR_VIEW, FILES_PLUGIN, SCRATCH_KIND, SCRATCH_STORAGE } from './view';

const claimSave = writeClaims<string>();
// A pane can accept input before its first layout acknowledgement.
// Only unfinished openings and edits that have yet to reach storage need
// a local reservation. Durable drafts are read directly from paneRecords.
type Draft = string | { unplaced: string };
const pending = new Map<string, { m: string; id: string; phase: 'opening' | 'editing' }>();
function isDraft(value: unknown): value is Draft {
  if (typeof value === 'string') return !!value;
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 1 || !('unplaced' in value)) return false;
  return typeof value.unplaced === 'string' && !!value.unplaced;
}

const texts = paneRecords(SCRATCH_STORAGE, isDraft, {
  reconcile(value, present) {
    if (typeof value === 'string') return present ? value : undefined;
    return present ? value.unplaced : value;
  },
  presence(m, id, on) {
    if (!on || !getUnsaved(m, L.viewKey(id))) guard(m, id, on);
  },
});

export function followScratches() {
  return texts.follow(() => {
    for (const [key, { m, id }] of pending) {
      const state = texts.panePresence(m, L.viewKey(id));
      if (state === 'removed' || state === 'present') pending.delete(key);
    }
    // A blocked write can leave a guard without any row to prune.
    for (const { m, pane, guard } of allUnsaved()) {
      if (editing.has(guard) && isPaneGone(m, pane) && !pending.has(texts.keyOf(m, pane))) setUnsaved(m, pane, undefined);
    }
  });
}

// The active edit is owned by its close guard. Only storage writes are
// debounced. Save, discard and subsequent keystrokes replace the owner.
const editing = new WeakMap<object, () => string>();

function guard(m: string, id: string, on: boolean, kept = true) {
  const pane = L.viewKey(id);
  if (getUnsaved(m, pane)?.resource) return;
  const next = on ? { name: t('files.scratch.title'), save: () => saveScratch(m, id), kept } : undefined;
  setUnsaved(m, pane, next);
  return next;
}

export function scratchText(m: string, id: string): string {
  const owner = getUnsaved(m, L.viewKey(id));
  const draft = (owner && editing.get(owner)?.()) ?? texts.get(m, id);
  return typeof draft === 'string' ? draft : (draft?.unplaced ?? '');
}

// Storage can be full, inaccessible or owned by a newer version. Preserve
// the text with its guard so explicit Save still works after unmount.
function persist(m: string, id: string, text: string) {
  const key = texts.keyOf(m, L.viewKey(id));
  const placement = pending.get(key);
  const draft = text && placement ? { unplaced: text } : text || undefined;
  const kept = texts.set(m, id, draft);
  if (placement?.phase === 'editing' && (kept || !text)) pending.delete(key);
  if (kept) return true;
  const owner = guard(m, id, !!text, false);
  if (owner) editing.set(owner, () => text);
  return false;
}

export function keepScratch(m: string, id: string, text: string) {
  if (persist(m, id, text)) guard(m, id, !!text);
}

export function dropScratch(m: string, id: string) {
  keepScratch(m, id, '');
}

export function editScratch(m: string, id: string, read: () => string) {
  const owner = guard(m, id, true);
  if (!owner) return;
  editing.set(owner, read);
  return () => {
    const pane = L.viewKey(id);
    if (getUnsaved(m, pane) !== owner || !editing.delete(owner)) return;
    if (isPaneGone(m, pane) && !pending.has(texts.keyOf(m, pane))) return dropScratch(m, id);
    persist(m, id, read());
  };
}

/** Opens a new scratchpad as a tab of the workspace shown on machine m. */
export async function openScratchpad(m: string) {
  const model = terms;
  const layout = model.layoutSynced(m) ? model.layout(m) : (await model.whenLayoutLoaded(m))();
  if (!layout || model !== terms) return '';
  const absent = (id: string) => !L.locate(layout, L.viewKey(id));
  const local = [...pending.values()].find((d) => d.m === m && d.phase === 'editing' && absent(d.id));
  const id = local?.id ?? texts.find(m, (id, draft) => typeof draft !== 'string' && absent(id)) ?? L.newId();
  const key = texts.keyOf(m, L.viewKey(id));
  const placement = { m, id, phase: 'opening' as const };
  pending.set(key, placement);
  try {
    const pane = await actions.openView(m, { plugin: FILES_PLUGIN, kind: SCRATCH_KIND }, { tab: true, id });
    const saved = pane && terms === model && (await model.whenLayoutCommitted(m))();
    if (saved && L.locate(saved, pane) && pending.get(key) === placement) pending.delete(key);
    return pane;
  } finally {
    if (pending.get(key) === placement) {
      const owner = getUnsaved(m, L.viewKey(id));
      if (owner && editing.has(owner)) pending.set(key, { m, id, phase: 'editing' });
      else pending.delete(key);
    }
  }
}

/** The name a scratchpad's file is offered: its first line's words (a
 * heading's without its marks), else untitled; Markdown. */
export function scratchName(text: string): string {
  const first = text.split('\n').find((l) => l.trim()) ?? '';
  const words = first
    .replace(/^\s*#+\s*/, '')
    .replace(/[/\\:*?"<>|\x00-\x1f\x7f]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 40)
    .trim()
    .replace(/^\.+/, '');
  return `${words || 'untitled'}.md`;
}

/** Where a scratchpad's Save asks to save it first: its workspace's folder
 * on its machine, else the machine's home. */
export function scratchFolder(m: string, id: string): string {
  const layout = terms.layout(m);
  const at = layout && L.locate(layout, L.viewKey(id));
  return (at && layout.workspaces[at.workspace]?.cwd) || useStore.getState().machines[m]?.info?.home || '~';
}

/** A cross-machine save can change the selected machine itself. */
export function captureScratchSave(m: string, to: string) {
  const model = terms;
  const session = model.layoutSession(m);
  const machine = captureMachine(to);
  const destination = model.capturePlacement(to);
  return () => session !== undefined && terms === model && session === model.layoutSession(m) && machine() && destination();
}

/** Saves a scratchpad as a file of its machine: asks where (the Save As
 * dialog, starting in scratchFolder), then saves it there (saveScratchTo);
 * true once saved. What closing its pane asks to save goes here; the pane's
 * own Save To asks in place (ScratchPane.tsx). */
export async function saveScratch(m: string, id: string): Promise<boolean> {
  const permitted = captureScratchSave(m, m);
  const path = await saveAsDialog(m, scratchFolder(m, id), scratchName(scratchText(m, id)));
  if (!path || !permitted()) return false;
  return saveScratchTo(m, id, { m, path });
}

/** Writes a scratchpad's text to a file (to.path on machine to.m), asking
 * before replacing a file there, and turns it into that file's editor: its
 * pane, on its own machine; on another machine the file opens in a new tab
 * there and the scratchpad's pane closes. True once saved; a failure is
 * said in a toast. */
export async function saveScratchTo(m: string, id: string, to: { m: string; path: string }): Promise<boolean> {
  const claim = claimSave(texts.keyOf(m, id), captureScratchSave(m, to.m));
  if (!claim) return false;
  try {
    return await writeScratch(m, id, to, claim.current);
  } finally {
    claim.release();
  }
}

async function writeScratch(m: string, id: string, to: { m: string; path: string }, permitted: () => boolean) {
  const text = scratchText(m, id);
  if (!text) return false;
  const pane = L.viewKey(id);
  const current = () => {
    const layout = terms.layout(m);
    const leaf = layout && L.findLeaf(layout, pane);
    return (
      permitted() &&
      leaf &&
      L.isPluginLeaf(leaf) &&
      leaf.view.plugin === FILES_PLUGIN &&
      leaf.view.kind === SCRATCH_KIND &&
      scratchText(m, id) === text
    );
  };
  if (!current()) return false;
  const { path } = to;
  const toast = (msg: string) => useStore.getState().toast(msg, undefined, undefined, 'error');
  try {
    await filesApi.write(to.m, path, text, 'new');
  } catch (e) {
    if (!(e instanceof ConflictError)) {
      toast(errorText(e));
      return false;
    }
    if (!current()) return false;
    const replace = await confirmDialog({
      title: t('files.scratch.replaceTitle'),
      message: t('files.scratch.replace', { path }),
      confirm: t('files.scratch.replaceConfirm'),
      danger: true,
    });
    if (!replace || !current()) return false;
    try {
      await filesApi.write(to.m, path, text, 'force');
    } catch (e2) {
      toast(errorText(e2));
      return false;
    }
  }
  if (!current()) {
    if (permitted() && scratchText(m, id) !== text) useStore.getState().toast(t('files.scratch.newer'));
    return false;
  }
  const editor = { plugin: FILES_PLUGIN, kind: EDITOR_VIEW, path };
  const confirmed = (layout: L.Layout | undefined, key: string) => {
    const leaf = layout && L.findLeaf(layout, key);
    return leaf && L.isPluginLeaf(leaf) && leaf.view.plugin === FILES_PLUGIN && leaf.view.kind === EDITOR_VIEW && leaf.view.path === path;
  };
  if (to.m !== m) {
    // Never remove the source on the strength of an optimistic destination tab.
    terms.subscribe(to.m);
    if (!current()) return false;
    const key = await actions.openView(to.m, editor, { tab: true });
    if (!key || !current()) return false;
    const read = await terms.whenLayoutCommitted(to.m);
    if (!current() || !confirmed(read(), key)) return false;
  }
  const owner = getUnsaved(m, pane);
  if (owner && editing.has(owner)) persist(m, id, text);
  const changed = terms.mutate(m, (l) =>
    to.m === m ? L.setViewKind(l, pane, { plugin: FILES_PLUGIN, kind: SCRATCH_KIND }, editor) : L.closePane(l, pane),
  );
  if (!changed) return false;
  const saved = (await terms.whenLayoutCommitted(m))();
  if (!saved || !permitted() || (to.m === m ? !confirmed(saved, pane) : L.locate(saved, pane))) return false;
  const remaining = scratchText(m, id);
  if (remaining && remaining !== text) return false;
  if (remaining) dropScratch(m, id);
  return true;
}
