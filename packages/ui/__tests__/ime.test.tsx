// @vitest-environment jsdom
// Keys an input method takes are its own: Enter that commits the letters
// typed with a Chinese input method does not also end a rename.
import { describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@workspace/ui/testing/teardown';
import { InlineRename } from '@workspace/ui/InlineRename';
import { guardImeKeys, imeKey } from '@workspace/ui/ime';

const key = (el: Element, init: KeyboardEventInit) =>
  el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));

describe('input method keys', () => {
  const ui = withTestRoot();

  it('knows a composing keydown by its flag or its key code', () => {
    expect(imeKey({ isComposing: true, keyCode: 13 })).toBe(true);
    expect(imeKey({ isComposing: false, keyCode: 229 })).toBe(true);
    expect(imeKey({ isComposing: false, keyCode: 13 })).toBe(false);
  });

  it('leaves a rename open on the Enter that commits a composition', async () => {
    const done = vi.fn();
    await ui.renderAsync(createElement(InlineRename, { value: 'old', onDone: done }));
    const input = ui.host.querySelector('input')!;
    input.value = 'my tab';
    await act(async () => void key(input, { key: 'Enter', isComposing: true }));
    await act(async () => void key(input, { key: 'Enter', keyCode: 229 }));
    await act(async () => void key(input, { key: 'Escape', isComposing: true }));
    expect(done).not.toHaveBeenCalled();
    input.value = 'mytab';
    await act(async () => void key(input, { key: 'Enter' }));
    expect(done).toHaveBeenCalledWith('mytab');
  });

  it('keeps composing keys of text fields from the page, not those of a terminal', () => {
    const off = guardImeKeys();
    const seen: string[] = [];
    const listen = (e: Event) => seen.push((e.target as HTMLElement).className);
    document.addEventListener('keydown', listen);
    const field = Object.assign(document.createElement('input'), { className: 'field' });
    const term = document.createElement('div');
    term.className = 'term-host';
    const ta = Object.assign(document.createElement('textarea'), { className: 'term-input' });
    term.append(ta);
    ui.host.append(field, term);
    key(field, { key: 'Enter', isComposing: true });
    key(ta, { key: 'Enter', isComposing: true });
    key(field, { key: 'Enter' });
    expect(seen).toEqual(['term-input', 'field']);
    off();
    key(field, { key: 'Enter', isComposing: true });
    expect(seen).toHaveLength(3);
    document.removeEventListener('keydown', listen);
  });
});
