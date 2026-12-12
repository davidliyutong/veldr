// @vitest-environment jsdom
//
// The kit's quick input (web/src/ui/QuickInput.tsx): one line with
// suggestions (a combo box) at the top of the window or under an element;
// typing filters the suggestions, the arrow keys move through them, Enter
// takes the one they are on or what is typed, a press takes a suggestion;
// validate keeps Enter waiting with its message under the line; Escape and
// a press outside cancel; quickInput() resolves with the answer, undefined
// when cancelled, and another one cancels it.

import { afterEach, describe, expect, it } from 'vitest';
import { act } from 'react';

import { quickInput } from '../ui';
import { resetOverlays } from '../ui/overlay';
import { t } from '../i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(async () => {
  // Whatever is still open is cancelled, its root gone.
  if (field()) await key('Escape');
  await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
  resetOverlays();
});

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const field = () => $<HTMLInputElement>('.ui-quick-input-field');
const options = () => [...document.querySelectorAll('.ui-quick-input-option')].map((o) => o.textContent);
/** A key; what it settles (the root's unmount, a microtask later) inside act. */
async function key(k: string, init: KeyboardEventInit = {}, el: Element = document.activeElement ?? document.body) {
  const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
  await act(async () => void el.dispatchEvent(e));
  return e;
}
function type(text: string) {
  const el = field()!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
/** Opens one and lets it mount; its answer is `answer` (wrapped, or
 * awaiting this would wait for it). */
async function open(o: Parameters<typeof quickInput>[0]): Promise<{ answer: Promise<string | undefined> }> {
  let answer!: Promise<string | undefined>;
  await act(async () => {
    answer = quickInput(o);
    await Promise.resolve();
  });
  return { answer };
}
const flush = () => act(async () => void (await Promise.resolve()));

describe('quickInput', () => {
  it('opens at the top, centered, named by its title, with what it was given selected; Enter takes what is typed', async () => {
    const { answer: p } = await open({ title: 'New branch', placeholder: 'Branch name', value: 'feature/' });
    const pop = $('.ui-quick-input')!;
    expect(pop.getAttribute('role')).toBe('dialog');
    expect(pop.getAttribute('aria-label')).toBe('New branch');
    expect(pop.hasAttribute('data-centered')).toBe(true);
    expect($('.ui-quick-input-title')!.textContent).toBe('New branch');
    expect(document.activeElement).toBe(field());
    expect(field()!.getAttribute('role')).toBe('combobox');
    expect(field()!.value).toBe('feature/');
    type('feature/find-bar');
    await key('Enter');
    await expect(p).resolves.toBe('feature/find-bar');
    await flush();
    expect(field()).toBeNull();
  });

  it('filters its suggestions as typed, and takes the one the arrow keys are on', async () => {
    const { answer: p } = await open({ title: 'Checkout', suggestions: ['main', 'feature/a', 'feature/b', 'release'] });
    expect(options()).toEqual(['main', 'feature/a', 'feature/b', 'release']);
    type('feat');
    expect(options()).toEqual(['feature/a', 'feature/b']);
    expect($('.ui-quick-input-list')!.getAttribute('role')).toBe('listbox');
    await key('ArrowDown');
    await key('ArrowDown');
    expect($('[data-focused]')!.textContent).toBe('feature/b');
    expect(field()!.getAttribute('aria-activedescendant')).toBe($('[data-focused]')!.id);
    await key('Enter');
    await expect(p).resolves.toBe('feature/b');
  });

  it('takes a suggestion pressed', async () => {
    const { answer: p } = await open({ suggestions: ['v1.0', 'v2.0'] });
    const second = [...document.querySelectorAll<HTMLElement>('.ui-quick-input-option')][1]!;
    await act(async () => {
      second.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0 }));
      second.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      second.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0 }));
      second.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
      second.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, detail: 1 }));
    });
    await expect(p).resolves.toBe('v2.0');
  });

  it('suggests from a function of what is typed', async () => {
    const asked: string[] = [];
    const { answer: p } = await open({
      suggestions: async (q) => {
        asked.push(q);
        return q ? [`${q}-1`, `${q}-2`] : [];
      },
    });
    type('tag');
    await flush();
    await flush();
    expect(options()).toEqual(['tag-1', 'tag-2']);
    expect(asked).toContain('tag');
    await key('Escape');
    await expect(p).resolves.toBeUndefined();
  });

  it('waits while validate says what is wrong, saying it under the line', async () => {
    const { answer: p } = await open({ validate: (v) => (/\s/.test(v) ? 'No spaces' : undefined) });
    await key('Enter');
    const describedBy = () => document.getElementById(field()!.getAttribute('aria-describedby') ?? '')?.textContent;
    expect(describedBy()).toBe(t('ui.valid.required'));
    type('bad name');
    expect(field()!.getAttribute('aria-invalid')).toBe('true');
    expect(describedBy()).toBe('No spaces');
    await key('Enter');
    expect(field()).not.toBeNull();
    type('good');
    expect(field()!.hasAttribute('aria-invalid')).toBe(false);
    await key('Enter');
    await expect(p).resolves.toBe('good');
  });

  it('takes an empty line when optional (a message), still validating what is typed', async () => {
    const { answer: p } = await open({ optional: true, validate: (v) => (v === 'x' ? 'Not x' : undefined) });
    expect(field()!.hasAttribute('aria-invalid')).toBe(false);
    type('x');
    expect(field()!.getAttribute('aria-invalid')).toBe('true');
    type('');
    await key('Enter');
    await expect(p).resolves.toBe('');
  });

  it('cancels with Escape, a press outside, or another quick input; opens under an element', async () => {
    const { answer: a } = await open({ title: 'one' });
    await key('Escape');
    await expect(a).resolves.toBeUndefined();
    await flush();

    const { answer: b } = await open({ title: 'two' });
    await act(async () => void document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })));
    await expect(b).resolves.toBeUndefined();
    await flush();

    const button = document.createElement('button');
    document.body.append(button);
    try {
      const { answer: c } = await open({ title: 'three', anchor: button });
      expect($('.ui-quick-input')!.hasAttribute('data-centered')).toBe(false);
      const { answer: d } = await open({ title: 'four' });
      await expect(c).resolves.toBeUndefined();
      type('x');
      await key('Enter');
      await expect(d).resolves.toBe('x');
    } finally {
      button.remove();
    }
  });
});
