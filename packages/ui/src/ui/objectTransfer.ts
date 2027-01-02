import { commandWindow, followWindows } from '../window';
// Objects (references of packages/ui/src/objects.ts) carried by a drag or by the
// clipboard, the one way the UI hands things from one place to another
// (docs/features/52-ui-components.md#drops-and-cut-and-paste).
//
// - A drag of objects puts their references under OBJECTS_MIME and, as an
//   empty type each, the kinds it carries (objectKindType): while a drag is
//   over a target only its types can be read, so a drag from another window
//   of the page tells its kinds before it drops. One started in this window
//   is known whole (its references) at once.
// - ⌘X (Ctrl+X) on objects puts the same references on the system
//   clipboard, with what they name as text (objectText: a path, a hash), so
//   a paste anywhere else is the text and a paste on a target the drop. The
//   clipboard is the system's, not the page's: what the user copies after
//   a cut replaces it, so ⌘V never pastes objects cut before text copied
//   since. Chromium keeps a copy event's types of its own on the system
//   clipboard, so another window of the page reads them too; a paste that
//   keeps only the text (Ctrl+Shift+V, the terminals' paste on Windows and
//   Linux, is Chromium's paste as plain text) gets them back from the text
//   this window wrote with them.
// - What was cut in this window shows as cut (useCut) until it is pasted,
//   Escape leaves it, or something else is copied here.
import { useSyncExternalStore } from 'react';
import { APP_SLUG } from '@workspace/client-core/brand';
import {
  OBJECT_KINDS,
  OBJECTS_MIME,
  decodeRefs,
  encodeRefs,
  readDragRefs,
  refKey,
  writeDragRefs,
  type ObjectKind,
  type ObjectRef,
} from '../objects';

/** The empty type a drag of objects carries for each kind among them
 * (DataTransfer lowercases types). */
export function objectKindType(kind: ObjectKind): string {
  return `application/x-${APP_SLUG}-object-${kind.toLowerCase()}`;
}

const KIND_OF_TYPE = new Map(OBJECT_KINDS.map((k) => [objectKindType(k), k] as const));

// ---- drags ----

/** The objects dragged from this window, from dragstart to dragend. */
let dragging: readonly ObjectRef[] | undefined;
const listening = new WeakSet<Window>();

/** Puts objects into a drag (at dragstart): their references, and their
 * kinds as types of their own. */
export function startObjectDrag(dt: Pick<DataTransfer, 'setData'>, refs: readonly ObjectRef[]) {
  writeDragRefs(dt, refs);
  for (const kind of new Set(refs.map((r) => r.kind))) dt.setData(objectKindType(kind), '');
  dragging = refs;
  // A drag ends with dragend at its source, also when the source is gone
  // meanwhile (a row windowed out of view): the window hears it too.
  const owner = commandWindow();
  if (owner && !listening.has(owner)) {
    listening.add(owner);
    owner.addEventListener('dragend', endObjectDrag, true);
  }
}

/** The drag of objects started here ended (dropped or not). */
export function endObjectDrag() {
  dragging = undefined;
}

/** A drag over a target, as far as it can be known before it drops. */
export interface DragOffer {
  /** The objects dragged: known before the drop only for a drag of this
   * window; from another window they are read at the drop. */
  refs?: readonly ObjectRef[];
  /** The kinds of the objects dragged. */
  kinds: ReadonlySet<ObjectKind>;
  /** Files from outside the page (the file manager, the desktop). */
  files: boolean;
  /** Alt (Option) held: a drop that moves copies instead. */
  alt: boolean;
  /** A paste of objects cut (⌘V), not a drag. */
  paste?: boolean;
}

/** What a drag over a target carries: objects, files from outside the
 * page, or neither (undefined: a drag of text, of a link). */
export function dragOffer(dt: Pick<DataTransfer, 'types'> | null | undefined, alt = false): DragOffer | undefined {
  if (!dt?.types) return undefined;
  const types = Array.from(dt.types);
  const files = types.includes('Files');
  if (!types.includes(OBJECTS_MIME)) return files ? { kinds: new Set(), files, alt } : undefined;
  const kinds = new Set<ObjectKind>();
  for (const type of types) {
    const kind = KIND_OF_TYPE.get(type);
    if (kind) kinds.add(kind);
  }
  if (dragging) return { refs: dragging, kinds: new Set(dragging.map((r) => r.kind)), files, alt };
  return { kinds, files, alt };
}

/** Files and folders of one machine. */
export interface PathRefs {
  m: string;
  paths: string[];
  /** Those of the paths that are folders. */
  dirs: ReadonlySet<string>;
}

/** The files and folders refs are, all of one machine; undefined when refs
 * hold another kind or several machines' (or nothing). */
export function pathRefs(refs: readonly ObjectRef[] | undefined): PathRefs | undefined {
  if (!refs?.length) return undefined;
  const m = refs[0].m;
  const paths: string[] = [];
  const dirs = new Set<string>();
  for (const r of refs) {
    if ((r.kind !== 'file' && r.kind !== 'dir') || r.m !== m) return undefined;
    paths.push(r.path);
    if (r.kind === 'dir') dirs.add(r.path);
  }
  return { m, paths, dirs };
}

/** The objects a drop carries; undefined when none or not valid. */
export function droppedObjects(dt: Pick<DataTransfer, 'types' | 'getData'> | null | undefined): ObjectRef[] | undefined {
  return dt ? readDragRefs(dt) : undefined;
}

// ---- the clipboard ----

/** What objects name as text, for a paste outside a target: a path, a
 * commit's hash, a process's id, a selection's text; "" for those named
 * by nothing a user types (a tab, a chat). */
export function objectText(ref: ObjectRef): string {
  switch (ref.kind) {
    case 'file':
    case 'dir':
    case 'gitChange':
      return ref.path;
    case 'repo':
      return ref.repo;
    case 'commit':
      return ref.hash;
    case 'process':
      return String(ref.pid);
    case 'port':
      return String(ref.port);
    case 'variable':
      return ref.name;
    case 'textSelection':
      return ref.text;
    default:
      return '';
  }
}

/** The objects this window put on the clipboard last, with their text. */
let written: { refs: readonly ObjectRef[]; text: string } | undefined;

/** The objects a paste carries (its clipboardData); undefined when the
 * clipboard holds none (text copied since, files of the computer). A
 * paste of plain text only is of the objects whose text this window wrote
 * last, when it is that text. */
export function clipboardObjects(dt: Pick<DataTransfer, 'types' | 'getData'> | null | undefined): ObjectRef[] | undefined {
  if (!dt?.types || typeof dt.getData !== 'function') return undefined;
  if (!Array.from(dt.types).includes(OBJECTS_MIME)) {
    const text = Array.from(dt.types).includes('text/plain') ? dt.getData('text/plain') : '';
    return written && text && text === written.text ? [...written.refs] : undefined;
  }
  const refs = decodeRefs(dt.getData(OBJECTS_MIME));
  return refs?.length ? refs : undefined;
}

/** Writes data to the system clipboard from a key's handler: a copy
 * event the page dispatches and fills (execCommand), the one way to put
 * types of the page's own there synchronously. False when the page cannot
 * (no document, the browser refused). */
export function writeClipboard(data: Record<string, string>): boolean {
  if (typeof commandWindow()?.document === 'undefined' || typeof commandWindow()?.document.execCommand !== 'function') return false;
  let wrote = false;
  const fill = (ev: ClipboardEvent) => {
    if (!ev.clipboardData) return;
    for (const [type, value] of Object.entries(data)) ev.clipboardData.setData(type, value);
    ev.preventDefault();
    // The copy is this one, not the focused element's own.
    ev.stopImmediatePropagation();
    wrote = true;
  };
  commandWindow()?.document.addEventListener('copy', fill, true);
  try {
    commandWindow()?.document.execCommand('copy');
  } catch {
    // Refused (no user activation): nothing is written.
  } finally {
    commandWindow()?.document.removeEventListener('copy', fill, true);
  }
  return wrote;
}

/** The data objects put on the clipboard: their references, and as text
 * what they name, one per line (extra: types of the caller's own). */
export function objectClipboardData(refs: readonly ObjectRef[], extra: Record<string, string> = {}): Record<string, string> {
  const text = refs.map(objectText).filter(Boolean).join('\n');
  written = text ? { refs, text } : undefined;
  return { ...extra, [OBJECTS_MIME]: encodeRefs(refs), ...(text ? { 'text/plain': text } : {}) };
}

// ---- what was cut ----

let cut: { refs: readonly ObjectRef[]; keys: ReadonlySet<string> } | undefined;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((fn) => fn());
let stopWatching: (() => void) | undefined;

/** Cuts objects (⌘X): their references and text on the system clipboard,
 * and shown as cut here (extra: types of the caller's own). False when the
 * clipboard could not be written. */
export function cutObjects(refs: readonly ObjectRef[], extra?: Record<string, string>): boolean {
  if (!refs.length) return false;
  const ok = writeClipboard(objectClipboardData(refs, extra));
  markCut(refs);
  return ok;
}

/** Shows objects as cut (a source that wrote the clipboard itself). */
export function markCut(refs: readonly ObjectRef[]) {
  if (!refs.length) return clearCut();
  cut = { refs, keys: new Set(refs.map(refKey)) };
  // Anything copied or cut since (text in a field, another list) replaces
  // what was cut; writeClipboard's own copy stops at its listener.
  stopWatching ??= followWindows((owner) => {
    const forget = () => clearCut();
    owner.document.addEventListener('copy', forget);
    owner.document.addEventListener('cut', forget);
    return () => {
      owner.document.removeEventListener('copy', forget);
      owner.document.removeEventListener('cut', forget);
    };
  });
  notify();
}

/** What was cut here no longer shows as cut (pasted, Escape). */
export function clearCut() {
  if (!cut) return;
  cut = undefined;
  stopWatching?.();
  stopWatching = undefined;
  notify();
}

/** The objects cut in this window, undefined when none. */
export function cutRefs(): readonly ObjectRef[] | undefined {
  return cut?.refs;
}

/** Whether an object is among those cut here. */
export function isCut(ref: ObjectRef, refs?: readonly ObjectRef[]): boolean {
  if (refs !== undefined) {
    const key = refKey(ref);
    return refs.some((r) => refKey(r) === key);
  }
  return !!cut?.keys.has(refKey(ref));
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

const snapshot = () => cut;

/** Re-renders as what was cut changes; isCut tells a row. */
export function useCut(): readonly ObjectRef[] | undefined {
  return useSyncExternalStore(subscribe, snapshot, snapshot)?.refs;
}
