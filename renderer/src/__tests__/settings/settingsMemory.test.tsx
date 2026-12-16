// @vitest-environment jsdom
// What the settings tab remembers (components/settings/memory.ts,
// state/store.ts lastSettingsView): the page and scope after it was closed,
// each page's scroll per scope, the sub-tabs and choices inside pages, with
// a place asked for (a deep link) winning over what is remembered.
import { beforeEach, describe, expect, it } from 'vitest';
import { act, createElement, useRef, type RefObject } from 'react';
import { withTestRoot } from '@test/teardown';
import { anyString, forgetSettingsScroll, oneOf, useRememberedScroll, useSettingsMemory } from '../../components/settings/memory';
import { storage } from '@workspace/client-core/brand';
import { lastMachinePage, lastSettingsView, loadSettingsTab, useStore } from '../../state/store';

const ui = withTestRoot();

beforeEach(() => {
  localStorage.clear();
  forgetSettingsScroll();
  useStore.setState({ settingsTab: undefined });
});

describe('the settings tab', () => {
  it('does not restore a damaged machine target as a global page', () => {
    storage.set('settingsMachinePages', 'null');
    expect(lastMachinePage('gpu')).toBeUndefined();
    const view = { machine: [], page: 'terminal' };
    storage.set('settingsLast', JSON.stringify(view));
    storage.set('settingsTab', JSON.stringify({ view, active: true }));
    expect(lastSettingsView()).toEqual({});
    expect(loadSettingsTab()).toBeUndefined();
    const s = useStore.getState();
    s.openSettings({ machine: 'gpu', page: 'keys' });
    expect(lastMachinePage('gpu')).toBe('keys');
    s.openSettings({ page: 'terminal' });
    s.openSettings({ restore: {} });
    expect(useStore.getState().settingsTab?.view).toEqual({});
  });
  it('keeps global settings independent of the last machine', () => {
    const s = useStore.getState();
    s.openSettings({ page: 'terminal' });
    s.setSettingsView({ page: 'notifications', machine: 'gpu' });
    s.showSettingsTab(false);
    s.openSettings('global');
    expect(useStore.getState().settingsTab?.view).toEqual({ page: 'terminal' });
    s.openSettings({ machine: 'gpu', page: 'notifications' });
    s.openSettings(false);
    expect(useStore.getState().settingsTab).toBeUndefined();
    // Settings asked for with nothing in particular (the menu, ⌘,).
    useStore.getState().openSettings('global');
    expect(useStore.getState().settingsTab).toEqual({ view: { page: 'terminal' }, active: true });
    // A place asked for wins.
    useStore.getState().openSettings(false);
    useStore.getState().openSettings({ page: 'keys' });
    expect(useStore.getState().settingsTab?.view).toEqual({ page: 'keys' });
  });
});

describe('a choice inside a page', () => {
  type Tab = 'a' | 'b' | 'c';
  let seen: Tab | undefined;
  let choose: ((v: Tab) => void) | undefined;
  function Probe({ asked }: { asked?: Tab }) {
    const [v, set] = useSettingsMemory<Tab>('probe.tab', 'a', oneOf(['a', 'b', 'c'] as const), asked);
    seen = v;
    choose = set;
    return null;
  }

  it('is shown again on the next visit, a place asked for winning and remembered in turn', async () => {
    await ui.renderAsync(createElement(Probe));
    expect(seen).toBe('a');
    await act(async () => choose!('b'));
    expect(seen).toBe('b');
    await ui.renderAsync(createElement('div'));
    await ui.renderAsync(createElement(Probe));
    expect(seen).toBe('b');
    await ui.renderAsync(createElement('div'));
    await ui.renderAsync(createElement(Probe, { asked: 'c' }));
    expect(seen).toBe('c');
    await ui.renderAsync(createElement('div'));
    await ui.renderAsync(createElement(Probe));
    expect(seen).toBe('c');
  });

  it('falls back to its default when what was remembered is no option now', async () => {
    localStorage.clear();
    let value: string | undefined;
    function Strict() {
      [value] = useSettingsMemory<'x' | 'y'>('probe.strict', 'x', oneOf(['x', 'y'] as const));
      return null;
    }
    function Loose() {
      const [v, set] = useSettingsMemory<string>('probe.strict', '', anyString);
      value = v;
      choose = set as (v: Tab) => void;
      return null;
    }
    await ui.renderAsync(createElement(Loose));
    await act(async () => choose!('gone' as Tab));
    await ui.renderAsync(createElement('div'));
    await ui.renderAsync(createElement(Strict));
    expect(value).toBe('x');
  });
});

describe("a page's scroll", () => {
  /** A scroller whose content is `content` px high in a 100 px view. */
  function fakeScroller(el: HTMLElement, content: { h: number }) {
    let top = 0;
    Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 100 });
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => content.h });
    Object.defineProperty(el, 'scrollTop', {
      configurable: true,
      get: () => top,
      set: (v: number) => {
        top = Math.max(0, Math.min(v, content.h - 100));
        el.dispatchEvent(new Event('scroll'));
      },
    });
  }
  const content = { h: 1000 };
  let el: HTMLDivElement | null = null;
  function Page({ k, skip = false }: { k: string; skip?: boolean }) {
    const ref = useRef<HTMLDivElement>(null);
    const set = (node: HTMLDivElement | null) => {
      if (node && node !== el) fakeScroller(node, content);
      el = node;
      (ref as RefObject<HTMLDivElement | null>).current = node;
    };
    useRememberedScroll(ref, k, () => skip);
    return createElement('div', { ref: set }, createElement('div'));
  }

  it('comes back per page and scope; a page not scrolled before starts at its top', async () => {
    content.h = 1000;
    await ui.renderAsync(createElement(Page, { k: ':terminal' }));
    await act(async () => {
      el!.scrollTop = 420;
    });
    // Another page: its own top, not the offset of the page before.
    await ui.renderAsync(createElement(Page, { k: ':notifications' }));
    expect(el!.scrollTop).toBe(0);
    // The tab hidden and shown again (unmounted): where it was left.
    await ui.renderAsync(createElement('div'));
    await ui.renderAsync(createElement(Page, { k: ':terminal' }));
    expect(el!.scrollTop).toBe(420);
    // The same page in a machine's scope is another place.
    await ui.renderAsync(createElement(Page, { k: 'gpu:terminal' }));
    expect(el!.scrollTop).toBe(0);
  });

  it('leaves the position to a row asked for', async () => {
    content.h = 1000;
    await ui.renderAsync(createElement(Page, { k: ':terminal' }));
    await act(async () => {
      el!.scrollTop = 300;
    });
    await ui.renderAsync(createElement('div'));
    await ui.renderAsync(createElement(Page, { k: ':terminal', skip: true }));
    expect(el!.scrollTop).toBe(0);
  });

  it('is not lost to content that arrives later: clamped scrolls are not saved', async () => {
    content.h = 1000;
    await ui.renderAsync(createElement(Page, { k: ':ai' }));
    await act(async () => {
      el!.scrollTop = 800;
    });
    await ui.renderAsync(createElement('div'));
    // Shown again before its content has loaded: the browser clamps.
    content.h = 150;
    await ui.renderAsync(createElement(Page, { k: ':ai' }));
    expect(el!.scrollTop).toBe(50);
    // Shown once more after it loaded: the offset it was left at.
    content.h = 1000;
    await ui.renderAsync(createElement('div'));
    await ui.renderAsync(createElement(Page, { k: ':ai' }));
    expect(el!.scrollTop).toBe(800);
  });
});
