// @vitest-environment jsdom
//
// Regression tests for Git panel performance invariants:
// 1. Typing in GitPanel's CommitBox triggers zero re-renders of file TreeRows.
// 2. History skips re-renders on sub-row scroll pixels, updates lane width only
//    when visible integer lanes change, and triggers loadMore imperatively.

import { fillInput } from '@workspace/ui/testing/input';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, Profiler, type ComponentProps } from 'react';
import { withTestRoot } from '@test/teardown';

const treeRowRenders = vi.hoisted(() => ({ count: 0 }));
const historyColumnsSeen = vi.hoisted(() => ({ set: new Set<unknown>(), lastWidth: '' }));

vi.mock('../../../../renderer/src/lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true } }));
vi.mock('../../../../renderer/src/editor/monaco', () => ({ createEditor: vi.fn(), createDiffEditor: vi.fn(), loadMonaco: vi.fn() }));
vi.mock('@host/tree', async (orig) => {
  const mod = await orig<typeof import('@host/tree')>();
  const OrigTreeRow = mod.TreeRow;
  return {
    ...mod,
    TreeRow: (props: ComponentProps<typeof OrigTreeRow>) => {
      treeRowRenders.count += 1;
      return createElement(OrigTreeRow, props);
    },
  };
});
vi.mock('@workspace/ui', async (orig) => {
  const mod = await orig<typeof import('@workspace/ui')>();
  const OrigTable = mod.Table;
  return {
    ...mod,
    Table: ((props: ComponentProps<typeof OrigTable>) => {
      historyColumnsSeen.set.add(props.columns);
      historyColumnsSeen.lastWidth = String(props.columns[0]?.width ?? '');
      return createElement(OrigTable, props);
    }) as typeof OrigTable,
  };
});

import { withPlugins, withService } from '@test/plugins';
import { readyMachine } from '@test/hub';
import { useStore } from '../../../../renderer/src/state/store';
import { FileDecorationsService, FileExplorerService, FileOpenerService } from '@host/services';
import { fileDecorationsApi } from '../../../files/ui/decorations';
import { fileOpenerApi } from '../../../files/ui/opener';
import { fileExplorerApi } from '../../../files/ui/ops';
import { gitPlugin } from '..';
import { History } from '../History';
import { panelMemory } from '../memory';
import { repoKey, useGit } from '../state';
import { flush, gitPanel, resetPanel, ROOT } from './gitPanelFixture';

withPlugins([gitPlugin]);
withService(FileDecorationsService, fileDecorationsApi);
withService(FileExplorerService, fileExplorerApi);
withService(FileOpenerService, fileOpenerApi);

const ui = withTestRoot();

afterEach(async () => {
  await ui.unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('GitPanel CommitBox isolation', () => {
  it('typing a commit message triggers zero TreeRow re-renders', async () => {
    resetPanel();
    const files = [
      { path: 'src/a.ts', x: 'M', y: '.', kind: 'changed' },
      { path: 'src/b.ts', x: '.', y: 'M', kind: 'changed' },
      { path: 'src/c.ts', x: '.', y: 'M', kind: 'changed' },
      { path: 'notes.md', x: '?', y: '?', kind: 'untracked' },
    ];
    vi.stubGlobal('fetch', async (input: string) => {
      const url = new URL(input, 'http://x');
      const action = url.pathname.split('/').pop()!;
      if (action === 'repo')
        return new Response(
          JSON.stringify({ root: ROOT, gitDir: ROOT + '/.git', commonDir: ROOT + '/.git', branch: 'main', head: 'h1', remotes: [] }),
        );
      if (action === 'status') return new Response(JSON.stringify({ branch: 'main', head: 'h1', ahead: 0, behind: 0, files }));
      if (action === 'stashes') return new Response(JSON.stringify([]));
      if (action === 'watch') return new Response(JSON.stringify({ token: 't' }));
      return new Response('{}');
    });
    const s = useStore.getState();
    s.setMachines([readyMachine('m', { home: ROOT })]);
    s.selectMachine('m');

    const p = gitPanel();
    try {
      await p.mount();
      const box = p.box();
      expect(box).not.toBeNull();
      expect(p.host.querySelectorAll('.git-row').length).toBeGreaterThanOrEqual(4);

      treeRowRenders.count = 0;
      for (const next of ['f', 'fi', 'fix', 'fix:', 'fix: ', 'fix: perf']) {
        await act(async () => fillInput(box, next));
      }
      expect(box.value).toBe('fix: perf');
      expect(treeRowRenders.count).toBe(0);
    } finally {
      await p.cleanup();
    }
  });
});

describe('History scroll quantization', () => {
  beforeEach(() => {
    resetPanel();
    useGit.setState({
      repos: {
        [repoKey('m', ROOT)]: {
          version: 1,
          refs: 1,
          readAt: 0,
          info: { root: ROOT, gitDir: ROOT + '/.git', commonDir: ROOT + '/.git', ahead: 0, behind: 0, remotes: [] },
        },
      },
    });
  });

  it('does not re-render on sub-row scroll pixels, updates only when lanes change, and triggers loadMore imperatively', async () => {
    // 55 commits: rows 0..39 are linear (1 lane); row 40 merges a side branch (2 lanes).
    const commits = Array.from({ length: 55 }, (_, i) => {
      const hash = `c${String(i).padStart(3, '0')}`;
      const next = i < 54 ? `c${String(i + 1).padStart(3, '0')}` : undefined;
      const parents = i === 40 && next ? [next, 'side_branch_tip'] : next ? [next] : [];
      return { hash, parents, author: 'Dev', email: 'd@x', date: 1_700_000_000 - i * 60, subject: `commit ${i}` };
    });
    const logCalls: URLSearchParams[] = [];
    vi.stubGlobal('fetch', async (input: string) => {
      const url = new URL(input, 'http://x');
      if (url.pathname.endsWith('/git/log')) {
        logCalls.push(url.searchParams);
        const skip = Number(url.searchParams.get('skip') ?? 0);
        if (skip === 0) return new Response(JSON.stringify({ commits, more: true, refs: [] }));
        return new Response(JSON.stringify({ commits: [], more: false, refs: [] }));
      }
      return new Response('{}');
    });

    let renders = 0;
    await act(async () => {
      ui.draw(
        createElement(
          Profiler,
          { id: 'history', onRender: () => void (renders += 1) },
          createElement(History, { m: 'm', root: ROOT, version: 1, branch: 'main', head: 'c000' }),
        ),
      );
    });
    await flush();
    expect(logCalls).toHaveLength(1);

    const rowsEl = ui.host.querySelector<HTMLElement>('[data-collection-rows]')!;
    expect(rowsEl).not.toBeNull();
    // Exact multiple of default compact row height (24px * 10 = 240px) so sub-row pixels stay in the same window.
    Object.defineProperty(rowsEl, 'clientHeight', { value: 240, configurable: true });
    rowsEl.scrollTop = 1;
    await act(async () => {
      rowsEl.dispatchEvent(new Event('scroll', { bubbles: true }));
    });

    // Sub-row scroll pixels within row 0 trigger zero renders of History OR Table.
    renders = 0;
    historyColumnsSeen.set.clear();
    const initialGraphWidth = historyColumnsSeen.lastWidth;
    for (let px = 2; px <= 20; px++) {
      rowsEl.scrollTop = px;
      await act(async () => {
        rowsEl.dispatchEvent(new Event('scroll', { bubbles: true }));
      });
    }
    expect(renders).toBe(0);
    expect(historyColumnsSeen.set.size).toBe(0);
    expect(panelMemory('m', ROOT).historyScroll).toBe(20);

    // Crossing row boundaries where visible lane count stays 1 still triggers zero History re-renders.
    for (const px of [30, 60, 90, 120]) {
      rowsEl.scrollTop = px;
      await act(async () => {
        rowsEl.dispatchEvent(new Event('scroll', { bubbles: true }));
      });
    }
    expect(historyColumnsSeen.set.size).toBe(0);
    expect(logCalls).toHaveLength(1);

    // Scrolling down into the merge region (2 lanes) and near the bottom updates lanes once
    // and triggers loadMore imperatively.
    rowsEl.scrollTop = 42 * 24;
    await act(async () => {
      rowsEl.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    await flush();
    expect(historyColumnsSeen.set.size).toBeGreaterThanOrEqual(1);
    expect(historyColumnsSeen.lastWidth).not.toBe(initialGraphWidth);
    expect(logCalls.length).toBeGreaterThanOrEqual(2);
    expect(logCalls[1].get('skip')).toBe('55');
  });
});
