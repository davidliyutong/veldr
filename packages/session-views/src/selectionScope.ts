import { isDomElement, commandWindow, isHtmlElement, isDomNode } from '@workspace/ui/window';
// Read-only text the user selects and copies (an AI result, a chat's
// transcript, a Markdown or file preview, a PDF's pages, a dialog) is a
// selection scope: an element marked data-select-scope, and every modal
// dialog. Its selection stays inside it: Cmd/Ctrl+A (and the desktop Edit
// menu's Select All) selects only its text, never the whole window's, and
// unhandled Select All, Undo/Redo/Cut, Save Page and Print keys outside
// editable fields and terminals are cancelled so browser document-wide
// defaults never bleed across panes or plugins. A drag that starts in a scope
// or on selectable text inside a pane, plugin panel, settings page or toast
// selects nothing outside that container (while the drag lasts, <html> has
// the class select-scoped and the container data-select-active, which
// styles/base.css makes the only text that can be selected).

import { isMac } from '@workspace/input/keys';

/** The attribute that makes an element a selection scope. */
export const SELECT_SCOPE = 'data-select-scope';

/** Props that make an element a selection scope. */
export const selectScope = { [SELECT_SCOPE]: '' } as const;

const SCOPES = `[${SELECT_SCOPE}], .modal`;
const ACTIVE = 'data-select-active';
const SCOPED = 'select-scoped';

const NON_TEXT_INPUT =
  'input[type="button" i], input[type="checkbox" i], input[type="color" i], input[type="file" i], input[type="hidden" i], input[type="image" i], input[type="radio" i], input[type="range" i], input[type="reset" i], input[type="submit" i]';
/** Editable text fields that keep native Select All, Undo, Redo and Cut. */
export const TEXT_FIELD = `input:not(${NON_TEXT_INPUT}), textarea:not(.term-host textarea), [contenteditable]:not([contenteditable="false"])`;
/** Lists, trees, grids and tab bars that handle Cmd/Ctrl+A in their own onKeyDown. */
const MULTI_SELECT = '[aria-multiselectable="true"], [aria-multiselectable=""]';
/** Subtrees kept mounted while hidden, off-stage or inert. */
export const HIDDEN_SUBTREE = '[hidden], [inert], .pane.kept';
/** Editors and terminals select their own text too, except in a scope
 * within them (an AI review card in an editor) and in what lies over a
 * terminal without being its text (data-term-overlay: the agent preview's
 * curtain). The nearest of these an element is in decides. */
const SELECTS_ITSELF = '.monaco-editor, .term-host, iframe';
const OVERLAY = '[data-term-overlay]';
const SURFACE = '.pane:not(.kept), .panel, .settings-panel';
const DRAG_BOUNDARY = '.pane:not(.kept), .panel-body, .settings-body, .toast';
const BACKDROP = '.modal-backdrop, .palette-backdrop';

const elementOf = (n: Node | null | undefined): Element | null => (!n ? null : isDomElement(n) ? n : n.parentElement);

const isShown = (el: Element): boolean => !el.closest(HIDDEN_SUBTREE);

/** Whether el's text is an editor's or a terminal's own. */
const selectsItself = (el: Element): boolean => !!el.closest(`${SELECTS_ITSELF}, ${OVERLAY}`)?.matches(SELECTS_ITSELF);

/** The scope el is in; null when there is none, it is hidden, or what el
 * is in selects its own text or items. */
function scopeOf(el: Element): Element | null {
  if (!isShown(el) || el.closest(TEXT_FIELD)) return null;
  const nearest = el.closest(`${SCOPES}, ${SELECTS_ITSELF}, ${OVERLAY}, ${MULTI_SELECT}`);
  return nearest && nearest.matches(SCOPES) && isShown(nearest) ? nearest : null;
}

/** The single visible scope inside `box`, when no visible self-selecting
 * editor or uncovered terminal competes with it in `box`. */
function soleUnambiguousScope(box: Element | null | undefined): Element | undefined {
  if (!box || !isShown(box)) return undefined;
  const scopes = [...box.querySelectorAll(SCOPES)].filter((s) => isShown(s) && scopeOf(s) === s);
  if (scopes.length !== 1) return undefined;
  const sole = scopes[0];
  for (const self of box.querySelectorAll(SELECTS_ITSELF)) {
    if (!isShown(self) || sole.contains(self)) continue;
    if (self.matches('.term-host') && [...self.querySelectorAll(OVERLAY)].some(isShown)) continue;
    return undefined;
  }
  return sole;
}

/** The currently focused visible workspace pane in `doc`, when shown. */
function activePaneOf(doc: Document): HTMLElement | null {
  return (
    doc.querySelector<HTMLElement>('.tab-panes:not([hidden]) > .pane.focused:not(.kept):not([inert])') ??
    doc.querySelector<HTMLElement>('.tab-panes.alone:not([hidden]) > .pane:not(.kept):not([inert])')
  );
}

/** The scope a select-all at target selects: target's own, else the visible
 * one the selection is anchored in (when target is the page, holds it, or
 * shares its surface), else the sole unambiguous visible scope of target, its
 * surface, or (from the page with no modal open) the focused pane. */
export function scopeFor(target: EventTarget | null, doc: Document = commandWindow()?.document): Element | undefined {
  const el = isDomElement(target) ? target : null;
  if (!el || !isShown(el)) return undefined;
  const own = scopeOf(el);
  if (own) return own;
  if (el.closest(TEXT_FIELD) || selectsItself(el) || el.closest(MULTI_SELECT)) return undefined;
  const page = el === doc.body || el === doc.documentElement;
  const surface = page ? null : el.closest(SURFACE);
  const sel = doc.getSelection();
  const at = sel && sel.rangeCount > 0 ? elementOf(sel.anchorNode) : null;
  const anchored = at && isShown(at) ? scopeOf(at) : null;
  if (anchored && (page || el.contains(anchored) || (surface && surface.contains(anchored)))) return anchored;
  if (page) {
    if ([...doc.querySelectorAll(BACKDROP)].some(isShown)) return undefined;
    return soleUnambiguousScope(activePaneOf(doc));
  }
  return soleUnambiguousScope(el) ?? soleUnambiguousScope(surface);
}

/** The element inside `scope` where the current selection is anchored, or null
 * when there is no visible selection anchored inside `scope`. */
export function selectionAnchorIn(scope: Element): Element | null {
  if (!isShown(scope)) return null;
  const sel = scope.ownerDocument.defaultView?.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const at = elementOf(sel.anchorNode);
  return at && isShown(at) && scope.contains(at) ? at : null;
}

/** The elements inside `scope` holding the current non-collapsed selection's
 * anchor and focus endpoints (empty when nothing non-collapsed is selected
 * within `scope`). */
export function selectionEndpointElementsIn(scope: Element): Element[] {
  if (!isShown(scope)) return [];
  const sel = scope.ownerDocument.defaultView?.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return [];
  const out: Element[] = [];
  for (const node of [sel.anchorNode, sel.focusNode]) {
    const el = elementOf(node);
    if (el && isShown(el) && scope.contains(el) && !out.includes(el)) out.push(el);
  }
  return out;
}

/** Clears any DOM selection or focus trapped inside `container` (used when a
 * pane or tab transitions to kept/hidden). */
export function clearHiddenSubtreeState(container: Element | null | undefined): void {
  if (!container) return;
  const doc = container.ownerDocument;
  const active = doc.activeElement;
  if (isHtmlElement(active) && container.contains(active)) active.blur();
  const sel = doc.getSelection();
  if (!sel || sel.rangeCount === 0) return;
  for (const node of [sel.anchorNode, sel.focusNode]) {
    const el = elementOf(node);
    if (el && container.contains(el)) {
      sel.removeAllRanges();
      return;
    }
  }
}

/** Selects every text of scope. */
export function selectScopeText(scope: Element): void {
  const sel = scope.ownerDocument.getSelection();
  if (!sel) return;
  const range = scope.ownerDocument.createRange();
  range.selectNodeContents(scope);
  sel.removeAllRanges();
  sel.addRange(range);
}

const isPrimaryMod = (e: KeyboardEvent) => (isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey);

const isSelectAll = (e: KeyboardEvent) => (e.key ?? '').toLowerCase() === 'a' && !e.altKey && !e.shiftKey && isPrimaryMod(e);

const isGhostEditKey = (e: KeyboardEvent): boolean => {
  if (e.altKey) return false;
  const k = (e.key ?? '').toLowerCase();
  if (isMac) return e.metaKey && !e.ctrlKey && (k === 'z' || (k === 'x' && !e.shiftKey));
  return e.ctrlKey && !e.metaKey && (k === 'z' || (!e.shiftKey && (k === 'y' || k === 'x')));
};

const isSaveKey = (e: KeyboardEvent) => (e.key ?? '').toLowerCase() === 's' && !e.altKey && isPrimaryMod(e);

const isPrintKey = (e: KeyboardEvent) => (e.key ?? '').toLowerCase() === 'p' && !e.altKey && !e.shiftKey && isPrimaryMod(e);

/** Keeps selections and document-level editing shortcuts within their surface
 * boundaries in `win`; returns a disposer. */
export function containSelections(win: Window = commandWindow()): () => void {
  const doc = win.document;
  let pressed: Element | undefined;
  let active: Element | undefined;
  const forwardedSave = new WeakSet<KeyboardEvent>();

  const end = () => {
    pressed = undefined;
    if (!active) return;
    active.removeAttribute(ACTIVE);
    active = undefined;
    doc.documentElement.classList.remove(SCOPED);
  };
  const dragContainerOf = (el: Element): Element | undefined => {
    const own = scopeOf(el);
    if (own) return own;
    if (!isShown(el) || el.closest(TEXT_FIELD) || selectsItself(el) || el.closest('[draggable="true"]')) return undefined;
    const boundary = el.closest(DRAG_BOUNDARY);
    if (!boundary || !isShown(boundary)) return undefined;
    const ua = win.getComputedStyle?.(el)?.userSelect;
    if (ua === 'none') return undefined;
    return boundary;
  };
  const onDown = (e: PointerEvent) => {
    end();
    // A finger's drag scrolls; touch selects with handles, not drags.
    if (e.button !== 0 || e.pointerType === 'touch') return;
    const el = isDomNode(e.target) ? elementOf(e.target) : null;
    pressed = el ? dragContainerOf(el) : undefined;
  };
  // Only a drag changes the page's styles (the whole page is styled again).
  const onMove = (e: PointerEvent) => {
    if (!pressed) return;
    if (!(e.buttons & 1)) {
      end();
      return;
    }
    if (active) return;
    active = pressed;
    active.setAttribute(ACTIVE, '');
    doc.documentElement.classList.add(SCOPED);
  };
  // What has the keyboard is in a scope (a dialog's button).
  const onScopeKey = (e: KeyboardEvent) => {
    if (e.defaultPrevented || !isSelectAll(e) || !isDomElement(e.target)) return;
    const scope = scopeOf(e.target);
    if (!scope) return;
    e.preventDefault();
    selectScopeText(scope);
  };
  // The page, or what holds a scope or the selection in one; blocks unhandled
  // document-wide Select All, ghost Undo/Redo/Cut, Save Page and Print leaks.
  const onKey = (e: KeyboardEvent) => {
    if (e.defaultPrevented || forwardedSave.has(e)) return;
    const el = isDomElement(e.target) ? e.target : null;
    if (isSelectAll(e)) {
      if (el && !scopeOf(el) && el.closest(TEXT_FIELD)) return;
      const scope = scopeFor(e.target, doc);
      e.preventDefault();
      if (scope) selectScopeText(scope);
      return;
    }
    if (isGhostEditKey(e)) {
      if (el && (el.closest(TEXT_FIELD) || el.closest('.monaco-editor, iframe') || (!isMac && el.closest('.term-host')))) return;
      e.preventDefault();
      return;
    }
    if (isSaveKey(e)) {
      if (el && (el.closest('iframe') || (!isMac && el.closest('.term-host')))) return;
      if ((!el || el === doc.body || el === doc.documentElement) && ![...doc.querySelectorAll(BACKDROP)].some(isShown)) {
        const paneRoot = activePaneOf(doc)?.querySelector<HTMLElement>('[data-autofocus]');
        if (paneRoot && isShown(paneRoot)) {
          const EventCtor = (win as Window & typeof globalThis).KeyboardEvent ?? KeyboardEvent;
          const clone = new EventCtor('keydown', {
            key: e.key,
            code: e.code,
            ctrlKey: e.ctrlKey,
            metaKey: e.metaKey,
            shiftKey: e.shiftKey,
            altKey: e.altKey,
            repeat: e.repeat,
            bubbles: true,
            cancelable: true,
          });
          forwardedSave.add(clone);
          paneRoot.dispatchEvent(clone);
        }
      }
      e.preventDefault();
      return;
    }
    if (isPrintKey(e)) {
      if (el && (el.closest('iframe') || (!isMac && el.closest('.term-host')))) return;
      e.preventDefault();
    }
  };
  // Native menu Edit -> Select All (webContents.selectAll()) sends no keydown
  // and dispatches selectstart at body / documentElement.
  const onSelectStart = (e: Event) => {
    if (e.defaultPrevented) return;
    if (e.target !== doc.body && e.target !== doc.documentElement) return;
    const activeEl = doc.activeElement;
    if (activeEl && !scopeOf(activeEl) && (activeEl.closest(TEXT_FIELD) || activeEl.closest('.monaco-editor, iframe'))) return;
    e.preventDefault();
    const scope = scopeFor(activeEl ?? doc.body, doc);
    if (scope) selectScopeText(scope);
  };

  win.addEventListener('pointerdown', onDown, true);
  win.addEventListener('pointermove', onMove, true);
  win.addEventListener('pointerup', end, true);
  win.addEventListener('pointercancel', end, true);
  win.addEventListener('blur', end);
  win.addEventListener('keydown', onScopeKey, true);
  win.addEventListener('keydown', onKey);
  doc.addEventListener('selectstart', onSelectStart);
  return () => {
    end();
    win.removeEventListener('pointerdown', onDown, true);
    win.removeEventListener('pointermove', onMove, true);
    win.removeEventListener('pointerup', end, true);
    win.removeEventListener('pointercancel', end, true);
    win.removeEventListener('blur', end);
    win.removeEventListener('keydown', onScopeKey, true);
    win.removeEventListener('keydown', onKey);
    doc.removeEventListener('selectstart', onSelectStart);
  };
}
