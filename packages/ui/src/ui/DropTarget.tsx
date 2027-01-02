import { commandWindow, isDomNode, windowLocal } from '../window';
// Drop targets (docs/features/52-ui-components.md#drops-and-cut-and-paste):
// one piece every surface takes objects with, so a drop looks and reads
// the same wherever it lands.
//
// - A target takes objects of given kinds (references, objectTransfer.ts),
//   files from outside the page, or both, and says what releasing them
//   does (describe): a line ("Insert path", "Copy to gpu-server:~/data"),
//   or why it does nothing ({ refuse }). A drag it does not take passes it
//   by, unmarked.
// - While a drag it takes is over it, the target is outlined (its overlay,
//   DropOverlay) and the line shows by the pointer (showDropHint), read to
//   assistive technology as it changes.
// - The keyboard's way is the clipboard's: objects cut (⌘X) and pasted
//   (⌘V) with the target focused do what their drop would; a paste of
//   anything else (text) is left to the target.
//
// React Aria's useDrag/useDrop were rejected: their keyboard drag hides the
// rest of the page from assistive technology and takes keys at the document
// while it lasts (a terminal's among them), a second keyboard model beside
// cut and paste; and its targets are only its own, where the panes' drops
// are pointer drags (drag.ts), which draw this hint too.
import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type ReactNode } from 'react';
import type { ObjectKind, ObjectRef } from '../objects';
import { clearCut, clipboardObjects, dragOffer, droppedObjects, type DragOffer } from './objectTransfer';
import { registerFloat } from './overlay';
import { showToast } from './toast';

/** What releasing here does: a line, the line with the drop's effect
 * (the cursor's: a move, a copy), or why nothing happens; undefined when
 * the target does not take what is dragged. */
export type DropVerdict = string | { text: string; effect?: 'copy' | 'move' | 'link' } | { refuse: string } | undefined;

/** A verdict made one shape. */
export interface DropHint {
  text: string;
  refused: boolean;
  effect: 'copy' | 'move' | 'link' | 'none';
}

export function resolveVerdict(v: DropVerdict): DropHint | undefined {
  if (v === undefined) return undefined;
  if (typeof v === 'string') return { text: v, refused: false, effect: 'copy' };
  if ('refuse' in v) return { text: v.refuse, refused: true, effect: 'none' };
  return { text: v.text, refused: false, effect: v.effect ?? 'copy' };
}

/** Released on a target, or pasted on it. */
export interface ObjectDrop {
  /** The objects; undefined for files from outside the page. */
  refs?: ObjectRef[];
  /** The drop's data, whose files are readable during the drop only. */
  dataTransfer?: DataTransfer;
  /** Alt (Option) was held. */
  alt: boolean;
  /** A paste of objects cut, not a drop. */
  paste?: boolean;
}

export interface DropTargetOptions {
  /** The kinds of objects it takes; a drag carrying another kind too passes
   * it by. */
  kinds?: readonly ObjectKind[];
  /** It takes files from outside the page. */
  files?: boolean;
  /** What releasing what is offered does (DropVerdict). */
  describe(offer: DragOffer): DropVerdict;
  onDrop(drop: ObjectDrop): void;
  /** Takes nothing now. */
  disabled?: boolean;
}

/** Whether a target of these options takes what is offered at all (its
 * kinds, files), before it describes it. */
export function offerFits(o: Pick<DropTargetOptions, 'kinds' | 'files' | 'disabled'>, offer: DragOffer | undefined): offer is DragOffer {
  if (!offer || o.disabled) return false;
  if (offer.refs?.length || offer.kinds.size) {
    const kinds = offer.refs ? new Set(offer.refs.map((r) => r.kind)) : offer.kinds;
    return !!o.kinds?.length && [...kinds].every((k) => o.kinds!.includes(k));
  }
  return offer.files && !!o.files;
}

/** The objects a paste carries that a target of these options takes, and
 * what it does with them: for a target that reads its own pastes (a field,
 * a terminal), as useDropTarget's paste does. Undefined: the paste is not
 * of objects it takes, and is the target's as before. */
export function pastedObjects(
  o: Pick<DropTargetOptions, 'kinds' | 'describe' | 'disabled'>,
  dt: Pick<DataTransfer, 'types' | 'getData'> | null | undefined,
): { refs: ObjectRef[]; hint: DropHint } | undefined {
  const refs = clipboardObjects(dt);
  if (!refs) return undefined;
  const offer: DragOffer = { refs, kinds: new Set(refs.map((r) => r.kind)), files: false, alt: false, paste: true };
  if (!offerFits({ ...o, files: false }, offer)) return undefined;
  const hint = resolveVerdict(o.describe(offer));
  return hint && { refs, hint };
}

/** Takes a paste of objects for a target that reads its own pastes: true
 * when it was one (done, or refused with a toast saying why), the paste
 * then taken from the field. */
export function takePastedObjects(
  o: Pick<DropTargetOptions, 'kinds' | 'describe' | 'disabled' | 'onDrop'>,
  ev: { clipboardData: DataTransfer | null; preventDefault(): void },
): boolean {
  const p = pastedObjects(o, ev.clipboardData);
  if (!p) return false;
  ev.preventDefault();
  if (p.hint.refused) showToast(p.hint.text, 'info');
  else {
    o.onDrop({ refs: p.refs, alt: false, paste: true });
    clearCut();
  }
  return true;
}

// ---- the hint by the pointer ----

interface HintState {
  el?: HTMLDivElement;
  owner?: Element;
  watching?: boolean;
  width: number;
  height: number;
  measured: boolean;
  lastText: string;
  lastTone: string;
  offFloat?: () => void;
}

const hints = windowLocal((): HintState => ({
  width: 0,
  height: 0,
  measured: false,
  lastText: '',
  lastTone: '',
}));

/** How far from the pointer the hint shows (below and right of it, clear
 * of the cursor). */
export const HINT_OFFSET = { x: 16, y: 20 };

function hintElement(target: Window): HTMLDivElement {
  const state = hints(target);
  if (state.el?.isConnected) return state.el;
  state.offFloat?.();
  state.offFloat = undefined;
  state.measured = false;
  state.lastText = '';
  state.lastTone = '';
  const hintEl = (state.el = target.document.createElement('div'));
  hintEl.className = 'ui-drop-hint';
  hintEl.setAttribute('role', 'status');
  hintEl.setAttribute('aria-live', 'polite');
  hintEl.dataset.float = '';
  hintEl.hidden = true;
  target.document.body.append(hintEl);
  if (!state.watching) {
    state.watching = true;
    // Off its target (to one that does not take the drag, which never
    // hears it), out of the window, or over: the hint goes.
    target.addEventListener(
      'dragover',
      (ev) => {
        if (state.owner && !(isDomNode(ev.target) && state.owner.contains(ev.target))) hideHint(target);
      },
      true,
    );
    const hide = () => hideHint(target);
    target.addEventListener('drop', hide, true);
    target.addEventListener('dragend', hide, true);
    target.document.addEventListener('dragleave', (ev) => {
      if (!ev.relatedTarget) hideHint(target);
    });
  }
  return hintEl;
}

/** Shows what releasing does by the pointer at (x, y) (at: the hint's own
 * corner there, as a pointer drag places it under its ghost), until
 * hideDropHint or, with an owner, the drag leaves the owner. */
export function showDropHint(text: string, x: number, y: number, o: { refused?: boolean; owner?: Element; at?: boolean } = {}) {
  const target = o.owner?.ownerDocument.defaultView ?? commandWindow();
  if (!target?.document) return;
  const el = hintElement(target);
  const state = hints(target);
  state.owner = o.owner;
  const tone = o.refused ? 'refuse' : 'accept';
  const wasHidden = el.hidden;
  let dirty = !state.measured || wasHidden;
  if (state.lastText !== text) {
    el.textContent = text;
    state.lastText = text;
    dirty = true;
  }
  if (state.lastTone !== tone) {
    el.dataset.tone = tone;
    state.lastTone = tone;
    dirty = true;
  }
  if (wasHidden) {
    el.hidden = false;
    state.offFloat?.();
    state.offFloat = registerFloat(el);
  }
  if (dirty) {
    state.width = el.offsetWidth;
    state.height = el.offsetHeight;
    state.measured = true;
  }
  let left = o.at ? x : x + HINT_OFFSET.x;
  let top = o.at ? y : y + HINT_OFFSET.y;
  // Kept in the window: left of the pointer near the right edge, above it
  // near the bottom.
  const w = state.width;
  const h = state.height;
  if (left + w > target.innerWidth - 4) left = Math.max(4, (o.at ? x : x - HINT_OFFSET.x) - w);
  if (top + h > target.innerHeight - 4) top = Math.max(4, y - h - (o.at ? 0 : 8));
  el.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
}

/** Hides the hint (only owner's, when given). */
export function hideDropHint(owner?: Element) {
  hideHint(owner?.ownerDocument.defaultView ?? commandWindow(), owner);
}
function hideHint(target: Window, owner?: Element) {
  const state = hints(target);
  const hintEl = state.el;
  if (!hintEl || (owner && state.owner && owner !== state.owner)) return;
  if (!hintEl.hidden) {
    hintEl.hidden = true;
    state.offFloat?.();
    state.offFloat = undefined;
  }
  if (state.lastText !== '') {
    hintEl.textContent = '';
    state.lastText = '';
  }
  state.measured = false;
  state.owner = undefined;
}

// ---- the target ----

/** The outline of a target a drag is over: put inside the target (which
 * is positioned), over its content; it takes no pointer. */
export function DropOverlay({ hint }: { hint: DropHint | undefined }): ReactNode {
  if (!hint) return null;
  return <div className="ui-drop-overlay" data-tone={hint.refused ? 'refuse' : 'accept'} aria-hidden="true" />;
}

export interface DropTargetHandlers<E extends HTMLElement> {
  onDragEnter(ev: DragEvent<E>): void;
  onDragOver(ev: DragEvent<E>): void;
  onDragLeave(ev: DragEvent<E>): void;
  onDrop(ev: DragEvent<E>): void;
  onPaste(ev: ClipboardEvent<E>): void;
  'data-drop'?: 'accept' | 'refuse';
}

export interface DropTargetState<E extends HTMLElement> {
  /** For the target's element. */
  props: DropTargetHandlers<E>;
  /** What releasing the drag over it now does; undefined when none is. */
  hint: DropHint | undefined;
  /** Its outline (DropOverlay), for the target's content. */
  overlay: ReactNode;
}

/** Makes an element a drop target (see the header). The element needs a
 * position of its own for the overlay. */
export function useDropTarget<E extends HTMLElement = HTMLElement>(options: DropTargetOptions): DropTargetState<E> {
  const opts = useRef(options);
  opts.current = options;
  const [hint, setHint] = useState<DropHint>();
  const shown = useRef<DropHint | undefined>(undefined);
  const owner = useRef<Element | null>(null);
  const set = (h: DropHint | undefined) => {
    if (shown.current?.text === h?.text && shown.current?.refused === h?.refused) return;
    shown.current = h;
    setHint(h);
  };
  useEffect(
    () => () => {
      if (owner.current) hideDropHint(owner.current);
    },
    [],
  );

  const judge = (offer: DragOffer | undefined): DropHint | undefined => {
    const o = opts.current;
    return offerFits(o, offer) ? resolveVerdict(o.describe(offer)) : undefined;
  };
  const over = (ev: DragEvent<E>) => {
    const h = judge(dragOffer(ev.dataTransfer, ev.altKey));
    if (!h) {
      if (shown.current) leave(ev.currentTarget);
      return;
    }
    // The innermost target decides; the page's refusal of stray files
    // (drop.ts) leaves a drop handled.
    ev.preventDefault();
    ev.stopPropagation();
    ev.dataTransfer.dropEffect = h.effect;
    owner.current = ev.currentTarget;
    set(h);
    showDropHint(h.text, ev.clientX, ev.clientY, { refused: h.refused, owner: ev.currentTarget });
  };
  const leave = (el: Element) => {
    set(undefined);
    hideDropHint(el);
  };

  const props: DropTargetHandlers<E> = {
    onDragEnter: over,
    onDragOver: over,
    onDragLeave: (ev) => {
      if (!ev.currentTarget.contains(ev.relatedTarget as Node | null)) leave(ev.currentTarget);
    },
    onDrop: (ev) => {
      const offer = dragOffer(ev.dataTransfer, ev.altKey);
      const before = judge(offer);
      leave(ev.currentTarget);
      if (!before) return;
      ev.preventDefault();
      ev.stopPropagation();
      if (before.refused) return;
      const o = opts.current;
      const objects = !!offer && (!!offer.refs?.length || offer.kinds.size > 0);
      if (!objects) return o.onDrop({ dataTransfer: ev.dataTransfer, alt: ev.altKey });
      const refs = droppedObjects(ev.dataTransfer);
      if (!refs?.length) return;
      // From another window the objects are known only now: asked again.
      if (!offer!.refs) {
        const now = judge({ ...offer!, refs, kinds: new Set(refs.map((r) => r.kind)) });
        if (!now) return;
        if (now.refused) return void showToast(now.text, 'info');
      }
      o.onDrop({ refs, dataTransfer: ev.dataTransfer, alt: ev.altKey });
    },
    onPaste: (ev) => {
      if (ev.defaultPrevented) return;
      takePastedObjects(opts.current, ev);
    },
  };
  if (hint) props['data-drop'] = hint.refused ? 'refuse' : 'accept';
  return { props, hint, overlay: <DropOverlay hint={hint} /> };
}
