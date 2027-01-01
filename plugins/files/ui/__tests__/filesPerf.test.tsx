// @vitest-environment jsdom
//
// Regression tests for Files panel performance invariants:
// 1. `sortEntries(entries, order)` caches sorted arrays per `(entries, order)` in a WeakMap.
// 2. `filterHighlight` with a pre-compiled `CompiledFilter` allocates zero RegExps per row.
// 3. `setScrollMemory` updates scrollTop in place without cloning/filtering expanded entries,
//    and `FilesPanel` throttles scroll saves (flushing on unmount) and narrows `useTerms`.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, Profiler } from 'react';
import { withTestRoot } from '@test/teardown';

vi.mock('../../../../renderer/src/lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true } }));

import type { RemoteStat } from '@host/files';
import * as L from '@host/layout';
import { useTerms } from '../../../../renderer/src/state/terms';
import { readyMachine, seedMachines, settle } from '@test/hub';
import { inPanel } from '@test/panel';
import { FilesPanel, SCROLL_SAVE_MS } from '../FilesPanel';
import {
  compileFilter,
  filterHighlight,
  flushKeptTrees,
  forgetPageTreeMemory,
  getScrollMemory,
  resetTreeMemory,
  setEdit,
  setExpanded,
  setScrollMemory,
  showRoot,
  sortEntries,
  useTree,
} from '../tree';

const ui = withTestRoot();

afterEach(async () => {
  await ui.unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Files tree sort & regex caching', () => {
  it('caches sortEntries per (entries, order) in a WeakMap', () => {
    const entries: RemoteStat[] = [
      { name: 'z.ts', is_dir: false, size: 10, mode: 0o644, mtime: 100 },
      { name: 'a.ts', is_dir: false, size: 20, mode: 0o644, mtime: 300 },
      { name: 'src', is_dir: true, size: 0, mode: 0o755, mtime: 200 },
    ];
    const firstDefault = sortEntries(entries, 'default');
    const secondDefault = sortEntries(entries, 'default');
    expect(secondDefault).toBe(firstDefault);
    expect(firstDefault.map((e) => e.name)).toEqual(['src', 'a.ts', 'z.ts']);

    const firstMod = sortEntries(entries, 'modified');
    const secondMod = sortEntries(entries, 'modified');
    expect(secondMod).toBe(firstMod);
    expect(firstMod).not.toBe(firstDefault);
    expect(firstMod.map((e) => e.name)).toEqual(['src', 'a.ts', 'z.ts']);

    // A distinct array reference computes a fresh sorted result.
    const fresh = sortEntries([...entries], 'default');
    expect(fresh).not.toBe(firstDefault);
    expect(fresh).toEqual(firstDefault);
  });

  it('reuses pre-compiled RegExp in filterHighlight without constructing new RegExp per row', () => {
    const compiled = compileFilter('\\d+', true);
    expect(compiled.highlightRe).toBeInstanceOf(RegExp);

    const origRegExp = globalThis.RegExp;
    const ctorSpy = vi.fn((...args: ConstructorParameters<typeof RegExp>) => new origRegExp(...args));
    vi.stubGlobal('RegExp', ctorSpy);
    try {
      for (let i = 0; i < 30; i++) {
        expect(filterHighlight('DeepTarget42.ts', compiled)).toEqual([[10, 12]]);
        expect(filterHighlight('a1b2c3.ts', compiled)).toEqual([
          [1, 2],
          [3, 4],
          [5, 6],
        ]);
        expect(filterHighlight('plain.ts', compiled)).toBeUndefined();
      }
      expect(ctorSpy).not.toHaveBeenCalled();
    } finally {
      vi.stubGlobal('RegExp', origRegExp);
    }
  });

  it('updates scrollTop in setScrollMemory without cloning/filtering expanded entries', () => {
    resetTreeMemory();
    forgetPageTreeMemory();
    useTree.setState({
      m: 'm',
      root: '/proj',
      expanded: Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`/proj/d${i}`, true as const])),
      dirs: {},
      mtimes: {},
      selection: ['/proj/d0'],
    });
    // First expanded update populates treeMemory via watchTree.
    setExpanded('/proj/d100', true);
    const entriesSpy = vi.spyOn(Object, 'entries');
    for (let px = 10; px <= 200; px += 10) {
      setScrollMemory('m', '/proj', px);
    }
    expect(entriesSpy).not.toHaveBeenCalled();
    expect(getScrollMemory('m', '/proj')).toBe(200);
    flushKeptTrees();
  });
});

describe('FilesPanel scroll throttling and narrow useTerms selector', () => {
  beforeEach(() => {
    resetTreeMemory();
    forgetPageTreeMemory();
    useTree.setState({ m: undefined, root: undefined, expanded: {}, dirs: {}, mtimes: {}, selection: [], filter: '', filterRegex: false });
    const layout: L.Layout = {
      version: 2,
      selected: 0,
      workspaces: [
        {
          id: 'w1',
          name: 'Work',
          cwd: '/proj',
          selected: 0,
          tabs: [{ id: 't1', root: { kind: 'leaf', id: 'p1', term: 'term-1' }, focused: 'p1' }],
        },
      ],
    };
    seedMachines([readyMachine('m', { kind: 'local', label: 'Local', home: '/home/u' })], 'm');
    useTerms.setState({
      machines: {
        m: { layout, terminals: { 'term-1': { id: 'term-1', title: 'zsh', cwd: '/proj' } as never } } as never,
      },
    });
    vi.stubGlobal('fetch', async (input: string) => {
      const url = new URL(input, 'http://x');
      if (url.pathname.endsWith('/list')) {
        const entries = Array.from({ length: 40 }, (_, i) => ({
          name: `f${String(i).padStart(2, '0')}.ts`,
          is_dir: false,
          size: 10,
          mode: 0o644,
          mtime: 1,
        }));
        return new Response(JSON.stringify({ dir: { path: '/proj', mtime: 1 }, entries }));
      }
      return new Response(JSON.stringify({ entries: [] }));
    });
  });

  it('skips FilesPanel re-renders when unrelated terminal state updates in useTerms', async () => {
    let renders = 0;
    await act(async () => {
      ui.draw(createElement(Profiler, { id: 'files-panel', onRender: () => void (renders += 1) }, inPanel(FilesPanel)));
    });
    for (let i = 0; i < 4; i++) await act(async () => settle());

    renders = 0;
    // Update unrelated terminal title & layout object while focused pane stays a terminal (no active editor path change).
    await act(async () => {
      useTerms.setState((s) => ({
        machines: {
          ...s.machines,
          m: {
            ...s.machines.m,
            layout: { ...s.machines.m.layout! },
            terminals: { 'term-1': { id: 'term-1', title: 'cargo build', cwd: '/proj' } as never },
          } as never,
        },
      }));
    });
    expect(renders).toBe(0);
  });

  it('scrolls to the row of a new name and keeps it, with its text, when scrolled away', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(100);
    await act(async () => {
      ui.draw(inPanel(FilesPanel));
    });
    for (let i = 0; i < 4; i++) await act(async () => settle());
    const el = ui.host.querySelector<HTMLElement>('.files-tree')!;
    const scrollTo = async (top: number) => {
      el.scrollTop = top;
      await act(async () => void el.dispatchEvent(new Event('scroll', { bubbles: true })));
      await act(async () => settle());
    };
    await scrollTo(600);
    expect(el.querySelector('[data-path="/proj/f00.ts"]')).toBeNull();

    await act(async () => setEdit({ kind: 'file', path: '/proj' }));
    const input = el.querySelector<HTMLInputElement>('input.files-edit')!;
    expect(el.scrollTop).toBe(0);
    expect(document.activeElement).toBe(input);

    input.value = 'draft.ts';
    await scrollTo(600);
    expect(el.querySelector('input.files-edit')).toBe(input);
    expect(input.value).toBe('draft.ts');
    await act(async () => setEdit(undefined));
  });

  it('throttles setScrollMemory writes while scrolling and flushes on timer or unmount', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await act(async () => {
      ui.draw(inPanel(FilesPanel));
    });
    await act(async () => {
      showRoot('m', '/proj');
      await Promise.resolve();
    });
    for (let i = 0; i < 4; i++) await act(async () => Promise.resolve());

    const el = ui.host.querySelector<HTMLElement>('.files-tree')!;
    expect(el).not.toBeNull();
    Object.defineProperty(el, 'scrollHeight', { value: 2000, configurable: true });

    // Rapid scroll events do not synchronously persist every pixel.
    for (let px = 10; px <= 100; px += 10) {
      el.scrollTop = px;
      await act(async () => {
        el.dispatchEvent(new Event('scroll', { bubbles: true }));
      });
    }
    expect(getScrollMemory('m', '/proj')).toBe(0);

    // After throttle window expires, latest scrollTop is saved.
    act(() => {
      vi.advanceTimersByTime(SCROLL_SAVE_MS);
    });
    expect(getScrollMemory('m', '/proj')).toBe(100);

    // Scrolling again and unmounting immediately flushes the pending scrollTop.
    el.scrollTop = 240;
    await act(async () => {
      el.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    expect(getScrollMemory('m', '/proj')).toBe(100);
    await ui.unmount();
    expect(getScrollMemory('m', '/proj')).toBe(240);
  });

  it('flushes throttled scrollTop before pagehide persistence and fast navigation', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await act(async () => {
      ui.draw(inPanel(FilesPanel));
    });
    await act(async () => {
      showRoot('m', '/proj');
      await Promise.resolve();
    });
    for (let i = 0; i < 4; i++) await act(async () => Promise.resolve());

    const el = ui.host.querySelector<HTMLElement>('.files-tree')!;
    Object.defineProperty(el, 'scrollHeight', { value: 2000, configurable: true });

    // Scroll within SCROLL_SAVE_MS, then trigger pagehide: must persist immediately to localStorage.
    el.scrollTop = 180;
    await act(async () => {
      el.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    expect(getScrollMemory('m', '/proj')).toBe(0);
    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(getScrollMemory('m', '/proj')).toBe(180);
    // Reloading memory from localStorage (forgetting in-memory page cache) must see 180.
    forgetPageTreeMemory();
    expect(getScrollMemory('m', '/proj')).toBe(180);

    // Scroll again and immediately navigate to another root within SCROLL_SAVE_MS:
    // the previous root's scrollTop must flush before switching roots.
    el.scrollTop = 310;
    await act(async () => {
      el.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    await act(async () => {
      showRoot('m', '/proj/sub');
      await Promise.resolve();
    });
    expect(getScrollMemory('m', '/proj')).toBe(310);
  });
});
