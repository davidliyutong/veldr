// @vitest-environment jsdom
// Selection scopes (selectionScope.ts): select-all with the keyboard or the
// selection in read-only text selects that text only; fields, editors and
// terminals keep their own select-all; a drag that starts in a scope makes
// it the only text that can be selected until the button is released.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clearHiddenSubtreeState,
  containSelections,
  scopeFor,
  SELECT_SCOPE,
  selectionAnchorIn,
  selectionEndpointElementsIn,
} from '@workspace/session-views/selectionScope';
import { isMac } from '@workspace/input/keys';

let off: () => void;

beforeEach(() => {
  document.body.innerHTML = `
    <div id="page">page text</div>
    <div id="pane" tabindex="0"><div id="list" ${SELECT_SCOPE}><p id="msg">a message</p><input id="field" value="typed"></div></div>
    <div class="monaco-editor"><div class="view-lines">code</div><div id="card" ${SELECT_SCOPE}>review card</div><textarea id="editor-input"></textarea></div>
    <div class="term-host"><textarea id="term-input"></textarea><div id="term-text">$ ls</div>
      <section data-term-overlay=""><div id="curtain-scroll" tabindex="0"><div id="curtain-list" ${SELECT_SCOPE}><p id="curtain-msg">agent says</p></div></div></section></div>
    <div class="modal-backdrop"><div class="modal" id="modal"><p id="dialog-text">Are you sure?</p><button id="ok">OK</button></div></div>`;
  off = containSelections(window);
});

afterEach(() => {
  off();
  document.body.innerHTML = '';
  document.getSelection()?.removeAllRanges();
});

const $ = (id: string) => document.getElementById(id)!;
const selectAll = (target: Element) => {
  const e = new KeyboardEvent('keydown', { key: 'a', metaKey: isMac, ctrlKey: !isMac, bubbles: true, cancelable: true });
  target.dispatchEvent(e);
  return e;
};

describe('selection scopes', () => {
  it('finds the scope of what has the keyboard or the selection, never of fields, editors or terminals', () => {
    expect(scopeFor($('msg'))).toBe($('list'));
    // A pane that holds one scope (a transcript's scroller with the keyboard).
    expect(scopeFor($('pane'))).toBe($('list'));
    // A card inside an editor is a scope; the editor's own text is not.
    expect(scopeFor($('card'))).toBe($('card'));
    expect(scopeFor(document.querySelector('.view-lines'))).toBeUndefined();
    expect(scopeFor($('editor-input'))).toBeUndefined();
    expect(scopeFor($('term-input'))).toBeUndefined();
    expect(scopeFor($('term-text'))).toBeUndefined();
    // A transcript over a terminal (the agent preview's curtain) is not the terminal's text.
    expect(scopeFor($('curtain-msg'))).toBe($('curtain-list'));
    expect(scopeFor($('curtain-scroll'))).toBe($('curtain-list'));
    expect(scopeFor($('field'))).toBeUndefined();
    // Every modal dialog is one.
    expect(scopeFor($('ok'))).toBe($('modal'));
    // The page with nothing selected in a scope is left to the page.
    expect(scopeFor(document.body)).toBeUndefined();
    document.getSelection()!.collapse($('dialog-text').firstChild!, 2);
    expect(scopeFor(document.body)).toBe($('modal'));
    expect(scopeFor($('page'))).toBeUndefined();
  });

  it("selects only a scope's text, leaves text fields their own select-all, and blocks page-wide select-all leaks", () => {
    document.getSelection()!.collapse($('msg').firstChild!, 1);
    const e = selectAll(document.body);
    expect(e.defaultPrevented).toBe(true);
    expect(document.getSelection()!.toString()).toBe('a message');

    expect(selectAll($('field')).defaultPrevented).toBe(false);
    expect(selectAll($('editor-input')).defaultPrevented).toBe(false);
    document.getSelection()!.removeAllRanges();
    expect(selectAll(document.body).defaultPrevented).toBe(true);
    expect(document.getSelection()!.toString()).toBe('');
    expect(selectAll($('page')).defaultPrevented).toBe(true);
    expect(document.getSelection()!.toString()).toBe('');
    // Non-text form controls (<input type="checkbox">, <select>) never leak select-all to the page.
    const check = document.createElement('input');
    check.type = 'checkbox';
    const selBox = document.createElement('select');
    $('page').append(check, selBox);
    expect(selectAll(check).defaultPrevented).toBe(true);
    expect(selectAll(selBox).defaultPrevented).toBe(true);
    // Other keys with the modifier are not select-all.
    const copy = new KeyboardEvent('keydown', { key: 'c', metaKey: isMac, ctrlKey: !isMac, bubbles: true, cancelable: true });
    $('msg').dispatchEvent(copy);
    expect(copy.defaultPrevented).toBe(false);
  });

  it("selects a dialog's text from whatever in it has the keyboard, also when the dialog keeps its keys to itself", () => {
    // Dialogs stop the keys pressed in them (Escape, their own) from reaching the window.
    $('modal').addEventListener('keydown', (e) => e.stopPropagation());
    $('ok').focus();
    const e = selectAll($('ok'));
    expect(e.defaultPrevented).toBe(true);
    expect(document.getSelection()!.toString()).toBe('Are you sure?OK');
    // A field in it keeps its own select-all.
    const field = document.createElement('input');
    $('modal').append(field);
    expect(selectAll(field).defaultPrevented).toBe(false);
    // What handles select-all itself before the window sees it is left alone.
    document.getSelection()!.removeAllRanges();
    $('pane').addEventListener('keydown', (ev) => ev.preventDefault());
    selectAll($('pane'));
    expect(document.getSelection()!.toString()).toBe('');
  });

  it('keeps a drag that starts in a scope within it until the button is released', () => {
    const pointer = (type: string, target: Element, buttons: number, button = 0) =>
      target.dispatchEvent(new MouseEvent(type, { bubbles: true, button, buttons }));
    const scoped = () => document.documentElement.classList.contains('select-scoped');
    // A click alone changes nothing.
    pointer('pointerdown', $('msg'), 1);
    pointer('pointerup', $('msg'), 0);
    expect(scoped()).toBe(false);
    // A drag out of it.
    pointer('pointerdown', $('msg'), 1);
    pointer('pointermove', $('page'), 1);
    expect(scoped()).toBe(true);
    expect($('list').hasAttribute('data-select-active')).toBe(true);
    pointer('pointerup', $('page'), 0);
    expect(scoped()).toBe(false);
    expect($('list').hasAttribute('data-select-active')).toBe(false);
    // Not from a field, an editor's text, the page or with another button.
    for (const from of [$('field'), document.querySelector('.view-lines')!, $('page')]) {
      pointer('pointerdown', from, 1);
      pointer('pointermove', $('page'), 1);
      expect(scoped()).toBe(false);
      pointer('pointerup', $('page'), 0);
    }
    pointer('pointerdown', $('msg'), 2, 2);
    pointer('pointermove', $('page'), 2);
    expect(scoped()).toBe(false);
    // Nor from a finger, whose drag scrolls.
    const touch = new MouseEvent('pointerdown', { bubbles: true, button: 0, buttons: 1 });
    Object.defineProperty(touch, 'pointerType', { value: 'touch' });
    $('msg').dispatchEvent(touch);
    pointer('pointermove', $('msg'), 1);
    expect(scoped()).toBe(false);
    pointer('pointerup', $('msg'), 0);
    // The window losing focus mid-drag ends it.
    pointer('pointerdown', $('card'), 1);
    pointer('pointermove', $('page'), 1);
    expect(scoped()).toBe(true);
    window.dispatchEvent(new Event('blur'));
    expect(scoped()).toBe(false);
    // Moving back in with button already released outside the window ends scoping cleanly.
    pointer('pointerdown', $('card'), 1);
    pointer('pointermove', $('page'), 1);
    expect(scoped()).toBe(true);
    pointer('pointermove', $('page'), 0);
    expect(scoped()).toBe(false);
  });

  it('reports selection anchor and non-collapsed endpoints inside a scope', () => {
    expect(selectionAnchorIn($('list'))).toBeNull();
    expect(selectionEndpointElementsIn($('list'))).toEqual([]);
    const sel = document.getSelection()!;
    sel.collapse($('msg').firstChild!, 1);
    expect(selectionAnchorIn($('list'))).toBe($('msg'));
    expect(selectionEndpointElementsIn($('list'))).toEqual([]);
    const range = document.createRange();
    range.selectNodeContents($('msg'));
    sel.removeAllRanges();
    sel.addRange(range);
    expect(selectionEndpointElementsIn($('list'))).toEqual([$('msg')]);
    expect(selectionEndpointElementsIn($('card'))).toEqual([]);
  });

  it('resolves the active focused pane or toolbar surface, ignores hidden/kept/inert subtrees, and handles native selectstart', () => {
    document.body.innerHTML = `
      <aside class="sidebar">sidebar chrome</aside>
      <div class="tab-panes">
        <div class="pane focused" id="md-pane">
          <div class="pane-header"><button id="hdr-btn">header</button></div>
          <div class="files-editor" id="ed-root" data-autofocus tabindex="-1">
            <div class="files-editor-bar"><button id="mode-btn">Preview</button></div>
            <div class="files-editor-host" id="ed-host" hidden><div class="monaco-editor"><div ${SELECT_SCOPE}>stale card</div></div></div>
            <div class="files-md-preview" id="md-preview" ${SELECT_SCOPE}><p>Markdown body</p></div>
          </div>
        </div>
        <div class="pane" id="other-pane"><div ${SELECT_SCOPE}><p>Other split</p></div></div>
        <div class="pane kept" id="kept-pane" inert><div id="kept-scope" ${SELECT_SCOPE}><p id="kept-text">Kept chat</p></div></div>
      </div>
      <aside class="panel"><div class="panel-body" id="plugin-body"><p id="plugin-text">Plugin list</p></div></aside>`;

    // Toolbar button, pane header, and document.body all select ONLY the focused Markdown preview, excluding plugins & splits.
    for (const target of [$('mode-btn'), $('hdr-btn'), document.body]) {
      document.getSelection()!.removeAllRanges();
      const ev = selectAll(target);
      expect(ev.defaultPrevented).toBe(true);
      expect(document.getSelection()!.toString()).toBe('Markdown body');
    }

    // Native menu Edit -> Select All (selectstart targeting document.body without keydown) scopes identically.
    document.getSelection()!.removeAllRanges();
    const nativeSelectAll = new Event('selectstart', { bubbles: true, cancelable: true });
    document.body.dispatchEvent(nativeSelectAll);
    expect(nativeSelectAll.defaultPrevented).toBe(true);
    expect(document.getSelection()!.toString()).toBe('Markdown body');

    // In Split mode (Monaco visible alongside preview), toolbar/body without preview selection does not guess; clicking preview selects preview.
    $('ed-host').removeAttribute('hidden');
    document.getSelection()!.removeAllRanges();
    expect(scopeFor(document.body)).toBeUndefined();
    expect(selectAll(document.body).defaultPrevented).toBe(true);
    expect(document.getSelection()!.toString()).toBe('');
    expect(selectAll($('md-preview')).defaultPrevented).toBe(true);
    expect(document.getSelection()!.toString()).toBe('Markdown body');

    // Kept/hidden subtree state cleanup clears stale selections and blurs trapped focus.
    const keptBtn = document.createElement('button');
    $('kept-pane').append(keptBtn);
    keptBtn.focus();
    const range = document.createRange();
    range.selectNodeContents($('kept-text'));
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
    expect(scopeFor(document.body)).toBeUndefined();
    clearHiddenSubtreeState($('kept-pane'));
    expect(document.getSelection()!.rangeCount).toBe(0);
    expect(document.activeElement).not.toBe(keptBtn);

    // Multi-select grids inside a modal keep their own Cmd/Ctrl+A in capture phase.
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.innerHTML = `<div class="modal"><div id="grid" role="grid" aria-multiselectable="true" tabindex="0">rows</div></div>`;
    document.body.append(backdrop);
    let gridHandled = false;
    $('grid').addEventListener('keydown', (ev) => {
      gridHandled = true;
      ev.preventDefault();
    });
    selectAll($('grid'));
    expect(gridHandled).toBe(true);

    // Structural drag inside a right-bar plugin panel stays confined to .panel-body.
    backdrop.remove();
    $('plugin-text').dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, buttons: 1 }));
    document.body.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, button: 0, buttons: 1 }));
    expect(document.documentElement.classList.contains('select-scoped')).toBe(true);
    expect($('plugin-body').hasAttribute('data-select-active')).toBe(true);
    document.body.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0, buttons: 0 }));
    expect(document.documentElement.classList.contains('select-scoped')).toBe(false);
  });

  it('cancels ghost Undo/Cut and unhandled Save/Print outside editable fields while forwarding body Save to the focused pane', () => {
    document.body.innerHTML = `
      <div class="tab-panes alone">
        <div class="pane">
          <div id="save-root" data-autofocus tabindex="-1"><p id="ro">read-only</p></div>
        </div>
      </div>
      <input id="other-input" value="draft">`;
    let saved = 0;
    $('save-root').addEventListener('keydown', (ev) => {
      if (ev.key.toLowerCase() === 's' && (ev.metaKey || ev.ctrlKey)) {
        saved++;
        ev.preventDefault();
      }
    });
    const press = (target: EventTarget, key: string, shiftKey = false) => {
      const ev = new KeyboardEvent('keydown', {
        key,
        metaKey: isMac,
        ctrlKey: !isMac,
        shiftKey,
        bubbles: true,
        cancelable: true,
      });
      target.dispatchEvent(ev);
      return ev;
    };
    // Ghost Undo/Redo/Cut on non-editable targets are cancelled; real text inputs keep theirs.
    expect(press($('ro'), 'z').defaultPrevented).toBe(true);
    expect(press($('ro'), 'z', true).defaultPrevented).toBe(true);
    expect(press($('ro'), 'x').defaultPrevented).toBe(true);
    expect(press($('other-input'), 'z').defaultPrevented).toBe(false);
    expect(press($('other-input'), 'x').defaultPrevented).toBe(false);

    // Save on document.body forwards to the focused pane's [data-autofocus] and cancels browser Save Page; Print is cancelled.
    expect(press(document.body, 's').defaultPrevented).toBe(true);
    expect(saved).toBe(1);
    expect(press($('ro'), 'p').defaultPrevented).toBe(true);
  });
});
