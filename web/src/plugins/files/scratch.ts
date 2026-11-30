// Scratchpads (the new-tab menu's Scratchpad): a pane of quick notes that
// is not a file yet. Its text is kept in this browser's storage as it is
// typed, by machine and pane, so that a reload or a restart of the app keeps
// it; it goes once the pane leaves its machine's layout (closed, its tab or
// workspace closed) or the machine is removed. Saving asks where, on the
// pane's machine (the Save As dialog), writes the file there and turns the
// pane into that file's editor.
import { storage } from '../../brand';
import { actions } from '../../actions';
import { confirmDialog, saveAsDialog } from '../../dialog';
import { t } from '../../i18n';
import { setUnsaved } from '../../state/panes';
import { useStore } from '../../state/store';
import { terms, useTerms, type MachineTerms } from '../../state/terms';
import * as L from '../../term/layout';
import { ConflictError, errorText, filesApi } from './api';

/** The pane view's kind. */
export const SCRATCH_KIND = 'scratch';

/** The storage key of the texts (App.tsx follows them from the start when
 * there are any). */
export const SCRATCH_STORAGE = 'scratch';
const KEY = SCRATCH_STORAGE;
type Texts = Record<string, string>;
const keyOf = (m: string, id: string) => `${m}\n${id}`;

function read(): Texts {
  try {
    const v: unknown = JSON.parse(storage.get(KEY) ?? '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Texts) : {};
  } catch {
    return {};
  }
}

function write(texts: Texts) {
  if (Object.keys(texts).length) storage.set(KEY, JSON.stringify(texts));
  else storage.remove(KEY);
}

/** The text kept for a scratchpad, "" for none. */
export function scratchText(m: string, id: string): string {
  const v = read()[keyOf(m, id)];
  return typeof v === 'string' ? v : '';
}

/** Keeps a scratchpad's text; an empty one keeps nothing. Closing its pane
 * asks first while it has text (its unsaved guard), leaving the page does
 * not: the text stays. */
export function keepScratch(m: string, id: string, text: string) {
  const texts = read();
  if (text) texts[keyOf(m, id)] = text;
  else delete texts[keyOf(m, id)];
  write(texts);
  guard(m, id, !!text);
}

function guard(m: string, id: string, on: boolean) {
  setUnsaved(m, L.viewKey(id), on ? { name: t('files.scratch.title'), save: () => saveScratch(m, id), kept: true } : undefined);
}

/** Forgets a scratchpad's text (saved as a file, or its pane gone). */
export function dropScratch(m: string, id: string) {
  keepScratch(m, id, '');
}

/** Forgets the texts of scratchpads gone: of machines removed, and of panes
 * a machine's layout (when it is read) no longer has. A machine whose
 * layout is not read keeps them. */
export function dropGoneScratches(machines: Record<string, MachineTerms> = useTerms.getState().machines) {
  const texts = read();
  const known = useStore.getState().machines;
  let changed = false;
  for (const k of Object.keys(texts)) {
    const [m, id] = k.split('\n');
    const layout = machines[m]?.layout;
    const removed = Object.keys(known).length > 0 && !known[m];
    if (removed || (layout && !L.findLeaf(layout, L.viewKey(id)))) {
      delete texts[k];
      guard(m, id, false);
      changed = true;
    }
  }
  if (changed) write(texts);
}

/** Follows the layouts, forgetting the texts of scratchpads gone; returns a
 * function that stops it. */
export function followScratches(): () => void {
  // The texts kept since an earlier page are asked about when closed, too.
  for (const k of Object.keys(read())) {
    const [m, id] = k.split('\n');
    guard(m, id, true);
  }
  dropGoneScratches();
  let last: unknown;
  return useTerms.subscribe((s) => {
    if (s.machines === last) return;
    last = s.machines;
    dropGoneScratches(s.machines);
  });
}

/** Opens a new scratchpad as a tab of the workspace shown on machine m. */
export function openScratchpad(m: string) {
  return actions.openView(m, { plugin: 'files', kind: SCRATCH_KIND }, { tab: true });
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

/** Saves a scratchpad as a file of its machine: asks where (starting in its
 * workspace's folder, else the home), asks before replacing a file there,
 * writes it, and turns the pane into that file's editor; true once saved. */
export async function saveScratch(m: string, id: string): Promise<boolean> {
  const text = scratchText(m, id);
  const layout = terms.layout(m);
  const at = layout && L.locate(layout, L.viewKey(id));
  const dir = (at && layout.workspaces[at.workspace]?.cwd) || useStore.getState().machines[m]?.info?.home || '~';
  const path = await saveAsDialog(m, dir, scratchName(text));
  if (!path) return false;
  const toast = (msg: string) => useStore.getState().toast(msg, undefined, undefined, 'error');
  try {
    await filesApi.write(m, path, text, 'new');
  } catch (e) {
    if (!(e instanceof ConflictError)) {
      toast(errorText(e));
      return false;
    }
    const replace = await confirmDialog({
      title: t('files.scratch.replaceTitle'),
      message: t('files.scratch.replace', { path }),
      confirm: t('files.scratch.replaceConfirm'),
      danger: true,
    });
    if (!replace) return false;
    try {
      await filesApi.write(m, path, text, 'force');
    } catch (e2) {
      toast(errorText(e2));
      return false;
    }
  }
  dropScratch(m, id);
  terms.mutate(m, (l) => L.setViewKind(l, L.viewKey(id), { plugin: 'files', kind: 'editor', path }));
  return true;
}
