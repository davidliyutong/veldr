// @vitest-environment jsdom
// Selection scopes (selectionScope.ts): select-all with the keyboard or the
// selection in read-only text selects that text only; fields, editors and
// terminals keep their own select-all; a drag that starts in a scope makes
// it the only text that can be selected until the button is released.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { containSelections, scopeFor, SELECT_SCOPE, selectionAnchorIn, selectionEndpointElementsIn } from '../selectionScope';
import { isMac } from '../keys';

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

  it("selects only a scope's text, and leaves fields and the page their own select-all", () => {
    document.getSelection()!.collapse($('msg').firstChild!, 1);
    const e = selectAll(document.body);
    expect(e.defaultPrevented).toBe(true);
    expect(document.getSelection()!.toString()).toBe('a message');

    expect(selectAll($('field')).defaultPrevented).toBe(false);
    expect(selectAll($('editor-input')).defaultPrevented).toBe(false);
    document.getSelection()!.removeAllRanges();
    expect(selectAll(document.body).defaultPrevented).toBe(false);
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
});
