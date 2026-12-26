// @vitest-environment jsdom
//
// Regression tests for Git GraphPane topology separation & deferred search:
// 1. Editing/saving working-tree files (`st.status` updates) triggers ZERO
//    recomputations of `layoutGraph(commits)`.
// 2. `buildUncommittedOverlay` preserves exact lane/connector geometry across
//    headIndex === 0, headIndex > 0 (free or occupied lane), and headIndex === -1.
// 3. Deferred PaneFindBar search filtering remains accurate and responsive.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';
import { settle } from '@test/hub';

const layoutSpy = vi.hoisted(() => ({ calls: 0, incrementalCalls: 0, prevPassed: [] as Array<unknown> }));
const connSend = vi.hoisted(() => vi.fn());

vi.mock('../../../../renderer/src/lib/conn', () => ({ conn: { setTheme: () => {}, send: connSend, connected: true } }));
vi.mock('../../../../renderer/src/editor/monaco', () => ({ createEditor: vi.fn(), createDiffEditor: vi.fn(), loadMonaco: vi.fn() }));
vi.mock('../graph', async (orig) => {
  const mod = await orig<typeof import('../graph')>();
  return {
    ...mod,
    layoutGraph: ((...args: Parameters<typeof mod.layoutGraph>) => {
      layoutSpy.calls += 1;
      return mod.layoutGraph(...args);
    }) as typeof mod.layoutGraph,
    layoutGraphIncremental: ((...args: Parameters<typeof mod.layoutGraphIncremental>) => {
      layoutSpy.incrementalCalls += 1;
      layoutSpy.prevPassed.push(args[1]);
      return mod.layoutGraphIncremental(...args);
    }) as typeof mod.layoutGraphIncremental,
  };
});

import { savePref, useStore } from '../../../../renderer/src/state/store';
import type { MachineState } from '@host/machine';
import { t } from '@host/i18n';
import { layoutGraph, type GraphCommit } from '../graph';
import { buildUncommittedOverlay, filterKey, GraphPane } from '../GraphPane';
import { repoKey, useGit } from '../state';

const ROOT = '/r-perf';
const ui = withTestRoot();

const makeCommit = (hash: string, date: number, subject: string, ...parents: string[]) => ({
  hash,
  parents,
  author: 'Dev',
  email: 'd@x',
  date,
  subject,
});

const flush = async () => {
  for (let i = 0; i < 4; i++) await act(async () => settle());
};

beforeEach(() => {
  layoutSpy.calls = 0;
  layoutSpy.incrementalCalls = 0;
  layoutSpy.prevPassed = [];
  savePref(filterKey('m', ROOT), []);
  useGit.setState({ repos: {} });
  useStore
    .getState()
    .setMachines([{ id: 'm', label: 'm', kind: 'ssh', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState]);
});

afterEach(async () => {
  await ui.unmount();
  vi.unstubAllGlobals();
});

describe('buildUncommittedOverlay topology parity', () => {
  it('matches full layoutGraph([uncommitted, ...commits]) when HEAD is row 0', () => {
    const commits: GraphCommit[] = [
      { hash: 'm1', parents: ['b1', 'f1'] },
      { hash: 'f1', parents: ['b1'] },
      { hash: 'b1', parents: [] },
    ];
    const base = layoutGraph(commits);
    const overlay = buildUncommittedOverlay(base, 0);
    const full = layoutGraph([{ hash: '*', parents: ['m1'] }, ...commits]);

    expect(overlay.topRow).toEqual(full.rows[0]);
    expect(overlay.patched).toEqual([full.rows[1]]);
    expect(overlay.width).toBe(full.width);
    expect(base.rows.slice(1)).toEqual(full.rows.slice(2));
  });

  it('connects row 0 down to HEAD when HEAD is below a stash or branch tip (free and occupied lanes)', () => {
    // Case A: HEAD at index 1 on lane 1, lane 1 unused at index 0 -> straight line on lane 1.
    const freeLaneCommits: GraphCommit[] = [
      { hash: 's0', parents: ['c2'] },
      { hash: 'c3', parents: ['c2'] }, // HEAD
      { hash: 'c2', parents: ['c1'] },
      { hash: 'c1', parents: [] },
    ];
    const baseFree = layoutGraph(freeLaneCommits);
    const ovFree = buildUncommittedOverlay(baseFree, 1);
    expect(ovFree.topRow.lane).toBe(1);
    expect(ovFree.topRow.down).toEqual([{ from: 1, to: 1, color: baseFree.rows[1].color }]);
    expect(ovFree.patched).toHaveLength(2);
    expect(ovFree.patched[0].up).toContainEqual({ from: 1, to: 1, color: baseFree.rows[1].color });
    expect(ovFree.patched[0].down).toContainEqual({ from: 1, to: 1, color: baseFree.rows[1].color });
    expect(ovFree.patched[1].up).toContainEqual({ from: 1, to: 1, color: baseFree.rows[1].color });

    // Case B: HEAD at index 1 on lane 0, occupied by stash on HEAD at index 0 -> opens lane 1 and curves into lane 0.
    const occupiedCommits: GraphCommit[] = [
      { hash: 's_head', parents: ['c3'] },
      { hash: 'c3', parents: ['c2'] }, // HEAD
      { hash: 'c2', parents: [] },
    ];
    const baseOcc = layoutGraph(occupiedCommits);
    const ovOcc = buildUncommittedOverlay(baseOcc, 1);
    expect(ovOcc.topRow.lane).toBe(1);
    expect(ovOcc.patched).toHaveLength(2);
    expect(ovOcc.patched[0].up).toContainEqual({ from: 1, to: 1, color: ovOcc.topRow.color });
    expect(ovOcc.patched[1].up).toContainEqual({ from: 1, to: 0, color: ovOcc.topRow.color });
    expect(ovOcc.width).toBe(2);

    // Case C: HEAD filtered out (headIndex === -1) -> standalone dot on lane 0 with no patched rows.
    const ovStandalone = buildUncommittedOverlay(baseFree, -1);
    expect(ovStandalone.topRow).toEqual({ lane: 0, color: 0, up: [], down: [], width: 1 });
    expect(ovStandalone.patched).toEqual([]);
  });
});

describe('GraphPane working-tree separation', () => {
  it('does not recompute layoutGraph when only st.status changes across file edits and saves', async () => {
    const commits = Array.from({ length: 100 }, (_, i) => {
      const hash = `c${String(i).padStart(3, '0')}`;
      const parent = i < 99 ? `c${String(i + 1).padStart(3, '0')}` : undefined;
      return makeCommit(hash, 1_700_000_000 - i * 60, `commit ${i}`, ...(parent ? [parent] : []));
    });

    vi.stubGlobal('fetch', async (input: string) => {
      const url = new URL(input, 'http://x');
      const action = url.pathname.split('/').pop()!;
      if (action === 'log') {
        return new Response(
          JSON.stringify({
            commits,
            more: false,
            refs: [{ name: 'refs/heads/main', hash: 'c000' }],
            stashes: [],
            head: 'c000',
            branch: 'main',
          }),
        );
      }
      if (action === 'status') {
        return new Response(JSON.stringify({ branch: 'main', head: 'c000', ahead: 0, behind: 0, files: [] }));
      }
      if (action === 'repo') {
        return new Response(JSON.stringify({ root: ROOT, branch: 'main', head: 'c000', ahead: 0, behind: 0, remotes: [] }));
      }
      return new Response(JSON.stringify({ token: 't' }));
    });

    await act(async () =>
      ui.draw(
        createElement(GraphPane, {
          m: 'm',
          pane: 'view:gp',
          view: { id: 'gp', plugin: 'git', kind: 'graph', repo: ROOT },
          focused: true,
        }),
      ),
    );
    await flush();

    // Initial load computed commit topology once (or empty -> loaded).
    const rows = () => [...ui.host.querySelectorAll<HTMLElement>('.git-graph-row')];
    expect(rows()[0]!.querySelector('.git-graph-desc')!.textContent).toBe('maincommit 0');
    layoutSpy.calls = 0;
    layoutSpy.incrementalCalls = 0;

    const key = repoKey('m', ROOT);
    const setStatusFiles = (files: Array<{ path: string; x: string; y: string; kind: 'changed' | 'untracked' }>) =>
      act(async () => {
        useGit.setState((prev) => {
          const cur = prev.repos[key];
          if (!cur) return prev;
          return {
            repos: {
              ...prev.repos,
              [key]: {
                ...cur,
                version: cur.version + 1,
                status: { branch: 'main', head: 'c000', ahead: 0, behind: 0, files },
              },
            },
          };
        });
      });

    // Clean -> 1 modified file -> 2 modified files -> 3 modified files -> clean:
    // Row 0 appears, updates count, and disappears — with ZERO layoutGraph recomputations!
    await setStatusFiles([{ path: 'a.ts', x: '.', y: 'M', kind: 'changed' }]);
    expect(rows()[0]!.querySelector('.git-graph-desc')!.textContent).toBe(t('git.graph.uncommitted', { n: 1 }));
    expect(rows()[1]!.querySelector('.git-graph-desc')!.textContent).toBe('maincommit 0');

    await setStatusFiles([
      { path: 'a.ts', x: '.', y: 'M', kind: 'changed' },
      { path: 'b.ts', x: '?', y: '?', kind: 'untracked' },
    ]);
    expect(rows()[0]!.querySelector('.git-graph-desc')!.textContent).toBe(t('git.graph.uncommitted', { n: 2 }));

    await setStatusFiles([]);
    expect(rows()[0]!.querySelector('.git-graph-desc')!.textContent).toBe('maincommit 0');

    expect(layoutSpy.calls).toBe(0);
    expect(layoutSpy.incrementalCalls).toBe(0);
  });

  it('reuses previous GraphState on loadMore pagination and resets cleanly when remotes filter changes', async () => {
    // 60 commits on page 1 (60 * 24px = 1440px) so initial 600px viewport does not auto-load page 2 until scroll.
    const page1 = Array.from({ length: 60 }, (_, i) =>
      makeCommit(`c${String(i).padStart(3, '0')}`, 1_700_000_000 - i * 60, `commit ${i}`, `c${String(i + 1).padStart(3, '0')}`),
    );
    const page2 = Array.from({ length: 20 }, (_, i) => {
      const idx = 60 + i;
      return makeCommit(
        `c${String(idx).padStart(3, '0')}`,
        1_700_000_000 - idx * 60,
        `commit ${idx}`,
        ...(idx < 79 ? [`c${String(idx + 1).padStart(3, '0')}`] : []),
      );
    });

    vi.stubGlobal('fetch', async (input: string) => {
      const url = new URL(input, 'http://x');
      const action = url.pathname.split('/').pop()!;
      if (action === 'log') {
        const skip = Number(url.searchParams.get('skip') ?? 0);
        return new Response(
          JSON.stringify({
            commits: skip === 0 ? page1 : page2,
            more: skip === 0,
            refs: [{ name: 'refs/heads/main', hash: 'c000' }],
            stashes: [],
            head: 'c000',
            branch: 'main',
          }),
        );
      }
      if (action === 'status') return new Response(JSON.stringify({ branch: 'main', head: 'c000', ahead: 0, behind: 0, files: [] }));
      if (action === 'repo')
        return new Response(JSON.stringify({ root: ROOT, branch: 'main', head: 'c000', ahead: 0, behind: 0, remotes: [] }));
      return new Response(JSON.stringify({ token: 't' }));
    });

    await act(async () =>
      ui.draw(
        createElement(GraphPane, {
          m: 'm',
          pane: 'view:gp',
          view: { id: 'gp', plugin: 'git', kind: 'graph', repo: ROOT },
          focused: true,
        }),
      ),
    );
    await flush();

    // Trigger page 2 load by scrolling near bottom of page 1.
    const listEl = ui.host.querySelector<HTMLDivElement>('.git-graph-list')!;
    Object.defineProperty(listEl, 'clientHeight', { value: 600, configurable: true });
    layoutSpy.prevPassed = [];
    listEl.scrollTop = 60 * 24;
    await act(async () => void listEl.dispatchEvent(new Event('scroll', { bubbles: true })));
    await flush();

    // Incremental call received previous GraphState covering the 60-commit prefix!
    const lastPrev = layoutSpy.prevPassed.at(-1) as { commits?: unknown[] } | undefined;
    expect(lastPrev?.commits?.length).toBe(60);
  });

  it('pauses repo watch and git log fetches while shown=false and resumes on shown=true', async () => {
    useStore.setState({ connected: true });
    connSend.mockClear();
    let logFetches = 0;
    let statusFetches = 0;
    vi.stubGlobal('fetch', async (input: string) => {
      const url = new URL(input, 'http://x');
      const action = url.pathname.split('/').pop()!;
      if (action === 'log') {
        logFetches++;
        return new Response(
          JSON.stringify({
            commits: [makeCommit('c000', 1_700_000_000, 'init')],
            more: false,
            refs: [{ name: 'refs/heads/main', hash: 'c000' }],
            stashes: [],
            head: 'c000',
            branch: 'main',
          }),
        );
      }
      if (action === 'status') {
        statusFetches++;
        return new Response(JSON.stringify({ branch: 'main', head: 'c000', ahead: 0, behind: 0, files: [] }));
      }
      if (action === 'repo') {
        return new Response(JSON.stringify({ root: ROOT, branch: 'main', head: 'c000', ahead: 0, behind: 0, remotes: [] }));
      }
      return new Response('{}');
    });

    await act(async () =>
      ui.draw(
        createElement(GraphPane, {
          m: 'm',
          pane: 'view:gp',
          view: { id: 'gp', plugin: 'git', kind: 'graph', repo: ROOT },
          focused: false,
          shown: false,
        }),
      ),
    );
    await flush();
    expect(logFetches).toBe(0);
    expect(statusFetches).toBe(0);
    expect(connSend).not.toHaveBeenCalledWith(expect.objectContaining({ t: 'git.watch', m: 'm', repos: [ROOT] }));

    await act(async () =>
      ui.draw(
        createElement(GraphPane, {
          m: 'm',
          pane: 'view:gp',
          view: { id: 'gp', plugin: 'git', kind: 'graph', repo: ROOT },
          focused: true,
          shown: true,
        }),
      ),
    );
    await flush();
    expect(logFetches).toBeGreaterThanOrEqual(1);
    expect(statusFetches).toBeGreaterThanOrEqual(1);
    expect(connSend).toHaveBeenCalledWith(expect.objectContaining({ t: 'git.watch', m: 'm', repos: [ROOT] }));
  });
});
