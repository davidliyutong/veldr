// Read-only text the user selects and copies (an AI result, a chat's
// transcript, a preview, a dialog) is a selection scope: an element marked
// data-select-scope, and every modal dialog. Its selection stays inside
// it: Cmd/Ctrl+A with the keyboard or the selection there selects only its
// text (not the whole window's), and a drag that starts in it selects
// nothing outside it (while the drag lasts, <html> has the class
// select-scoped and the scope data-select-active, which styles/base.css
// makes the only text that can be selected). Fields, editors and
// terminals keep their own select-all. Select-all with the keyboard in a
// scope is taken as the window first sees it (its capture), since a dialog
// keeps the keys pressed in it from reaching the window; the page or what
// holds a scope gets it only once nothing below took it (its bubbling).

import { isMac } from './keys';

/** The attribute that makes an element a selection scope. */
export const SELECT_SCOPE = 'data-select-scope';

/** Props that make an element a selection scope. */
export const selectScope = { [SELECT_SCOPE]: '' } as const;

const SCOPES = `[${SELECT_SCOPE}], .modal`;
const ACTIVE = 'data-select-active';
const SCOPED = 'select-scoped';

/** Fields select their own text. */
const FIELD = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';
/** Editors and terminals select their own text too, except in a scope
 * within them (an AI review card in an editor) and in what lies over a
 * terminal without being its text (data-term-overlay: the agent preview's
 * curtain). The nearest of these an element is in decides. */
const SELECTS_ITSELF = '.monaco-editor, .term-host, iframe';
const OVERLAY = '[data-term-overlay]';

const elementOf = (n: Node | null | undefined): Element | null => (!n ? null : n instanceof Element ? n : n.parentElement);

/** Whether el's text is an editor's or a terminal's own. */
const selectsItself = (el: Element) => !!el.closest(`${SELECTS_ITSELF}, ${OVERLAY}`)?.matches(SELECTS_ITSELF);

/** The scope el is in; null when there is none or what el is in selects
 * its own text. */
function scopeOf(el: Element): Element | null {
  if (el.closest(FIELD)) return null;
  const nearest = el.closest(`${SCOPES}, ${SELECTS_ITSELF}, ${OVERLAY}`);
  return nearest?.matches(SCOPES) ? nearest : null;
}

/** The scope a select-all at target selects: target's own, else the one
 * the selection is in (when target is the page or holds it), else the
 * only one target holds; undefined to leave it to the page. */
export function scopeFor(target: EventTarget | null, doc: Document = document): Element | undefined {
  const el = target instanceof Element ? target : null;
  if (!el) return undefined;
  const own = scopeOf(el);
  if (own) return own;
  if (el.closest(FIELD) || selectsItself(el)) return undefined;
  const page = el === doc.body || el === doc.documentElement;
  const sel = doc.getSelection();
  const at = sel && sel.rangeCount > 0 ? elementOf(sel.anchorNode) : null;
  const anchored = at ? scopeOf(at) : null;
  if (anchored && (page || el.contains(anchored))) return anchored;
  if (page) return undefined;
  const inner = el.querySelectorAll(SCOPES);
  return inner.length === 1 ? inner[0] : undefined;
}

/** The element inside `scope` where the current selection is anchored, or null
 * when there is no selection anchored inside `scope`. */
export function selectionAnchorIn(scope: Element): Element | null {
  const sel = scope.ownerDocument.defaultView?.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const at = elementOf(sel.anchorNode);
  return at && scope.contains(at) ? at : null;
}

/** The elements inside `scope` holding the current non-collapsed selection's
 * anchor and focus endpoints (empty when nothing non-collapsed is selected
 * within `scope`). */
export function selectionEndpointElementsIn(scope: Element): Element[] {
  const sel = scope.ownerDocument.defaultView?.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return [];
  const out: Element[] = [];
  for (const node of [sel.anchorNode, sel.focusNode]) {
    const el = elementOf(node);
    if (el && scope.contains(el) && !out.includes(el)) out.push(el);
  }
  return out;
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

const isSelectAll = (e: KeyboardEvent) =>
  (e.key ?? '').toLowerCase() === 'a' && !e.altKey && !e.shiftKey && (isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey);

/** Keeps selections within their scopes in win; returns a function that
 * ends it. */
export function containSelections(win: Window = window): () => void {
  const doc = win.document;
  let pressed: Element | undefined;
  let active: Element | undefined;

  const end = () => {
    pressed = undefined;
    if (!active) return;
    active.removeAttribute(ACTIVE);
    active = undefined;
    doc.documentElement.classList.remove(SCOPED);
  };
  const onDown = (e: PointerEvent) => {
    end();
    // A finger's drag scrolls; touch selects with handles, not drags.
    if (e.button !== 0 || e.pointerType === 'touch') return;
    const el = e.target instanceof Node ? elementOf(e.target) : null;
    pressed = (el && scopeOf(el)) ?? undefined;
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
  const select = (e: KeyboardEvent, scope: Element | null | undefined) => {
    if (!scope) return;
    e.preventDefault();
    selectScopeText(scope);
  };
  // What has the keyboard is in a scope (a dialog's button).
  const onScopeKey = (e: KeyboardEvent) => {
    if (e.defaultPrevented || !isSelectAll(e) || !(e.target instanceof Element)) return;
    select(e, scopeOf(e.target));
  };
  // The page, or what holds a scope or the selection in one.
  const onKey = (e: KeyboardEvent) => {
    if (e.defaultPrevented || !isSelectAll(e)) return;
    select(e, scopeFor(e.target, doc));
  };

  win.addEventListener('pointerdown', onDown, true);
  win.addEventListener('pointermove', onMove, true);
  win.addEventListener('pointerup', end, true);
  win.addEventListener('pointercancel', end, true);
  win.addEventListener('blur', end);
  win.addEventListener('keydown', onScopeKey, true);
  win.addEventListener('keydown', onKey);
  return () => {
    end();
    win.removeEventListener('pointerdown', onDown, true);
    win.removeEventListener('pointermove', onMove, true);
    win.removeEventListener('pointerup', end, true);
    win.removeEventListener('pointercancel', end, true);
    win.removeEventListener('blur', end);
    win.removeEventListener('keydown', onScopeKey, true);
    win.removeEventListener('keydown', onKey);
  };
}
