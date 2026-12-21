// @vitest-environment jsdom
//
// The Git graph pane (plugins/git/GraphPane.tsx) with the hub's routes
// stubbed: rows with badges, a commit's details with its files, compare
// with a Cmd/Ctrl-click, and the commit's context menu.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../../../../renderer/src/lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true } }));
vi.mock('../../../../renderer/src/editor/monaco', () => ({ createEditor: vi.fn(), createDiffEditor: vi.fn(), loadMonaco: vi.fn() }));

import { loadPref, savePref, useStore } from '../../../../renderer/src/state/store';
import { useSettings } from '@host/settings';
import type { MachineState } from '@host/machine';
import { useMenu, isItem } from '@workspace/ui/contextMenu';
import { activeFindTarget, paneFindKey } from '@host/findTarget';
import { t } from '@host/i18n';
import { filterKey, GraphPane } from '../GraphPane';
import { useGit } from '../state';
import { settle } from '@test/hub';

const ROOT = '/r';
const commit = (hash: string, date: number, subject: string, ...parents: string[]) => ({
  hash,
  parents,
  author: 'Ann',
  email: 'a@x',
  date,
  subject,
});

describe('GraphPane', () => {
  let host: HTMLDivElement;
  let root: Root;
  const shows: URLSearchParams[] = [];
  const logs: URLSearchParams[] = [];
  const posts: Array<{ action: string; body: unknown }> = [];
  /** Answers log requests instead of the page below, when set. */
  let logImpl: ((q: URLSearchParams) => Promise<Response>) | undefined;
  const flush = async () => {
    for (let i = 0; i < 4; i++) await act(async () => settle());
  };
  const rows = () => [...host.querySelectorAll<HTMLElement>('.git-graph-row')];
  const pickerRow = (text: string) => [...document.querySelectorAll<HTMLElement>('.picker-row')].find((r) => r.textContent === text)!;
  const mount = async () => {
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () =>
      root.render(
        createElement(GraphPane, { m: 'm', pane: 'view:g', view: { id: 'g', plugin: 'git', kind: 'graph', repo: ROOT }, focused: true }),
      ),
    );
    await flush();
  };

  beforeEach(async () => {
    shows.length = 0;
    logs.length = 0;
    posts.length = 0;
    savePref(filterKey('m', ROOT), []);
    logImpl = undefined;
    useGit.setState({ repos: {} });
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://x');
      const action = url.pathname.split('/').pop()!;
      if (init?.method === 'POST') {
        posts.push({ action, body: JSON.parse(String(init.body)) });
        return new Response('{}');
      }
      switch (action) {
        case 'log':
          logs.push(url.searchParams);
          if (logImpl) return logImpl(url.searchParams);
          return new Response(
            JSON.stringify({
              commits: [commit('m1', 30, 'Merge feature', 'b1', 'f1'), commit('f1', 20, 'feature work', 'b1'), commit('b1', 10, 'base')],
              more: false,
              refs: [
                { name: 'refs/heads/main', hash: 'm1' },
                { name: 'refs/heads/feature', hash: 'f1' },
                { name: 'refs/tags/v1', hash: 'b1' },
              ],
              stashes: [],
              head: 'm1',
              branch: 'main',
            }),
          );
        case 'show':
          shows.push(url.searchParams);
          return new Response(
            JSON.stringify({
              commit: {
                ...commit('f1', 20, 'feature work', 'b1'),
                committer: 'Ann',
                committerEmail: 'a@x',
                commitDate: 20,
                message: 'feature work\n\nbody',
              },
              base: 'b1',
              target: 'f1',
              files: [{ path: 'x.go', status: 'M', added: 3, deleted: 1 }],
            }),
          );
        case 'status':
          return new Response(
            JSON.stringify({ branch: 'main', head: 'm1', ahead: 0, behind: 0, files: [{ path: 'w', x: '.', y: 'M', kind: 'changed' }] }),
          );
        case 'repo':
          return new Response(JSON.stringify({ root: ROOT, branch: 'main', head: 'm1', ahead: 0, behind: 0, remotes: [] }));
      }
      return new Response(JSON.stringify({ token: 't' }));
    });
    const s = useStore.getState();
    s.setMachines([{ id: 'm', label: 'm', kind: 'ssh', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState]);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () =>
      root.render(
        createElement(GraphPane, { m: 'm', pane: 'view:g', view: { id: 'g', plugin: 'git', kind: 'graph', repo: ROOT }, focused: true }),
      ),
    );
    await flush();
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it('shows the working tree, the commits and their badges', () => {
    const r = rows();
    expect(r.map((x) => x.querySelector('.git-graph-desc')!.textContent)).toEqual([
      t('git.graph.uncommitted', { n: 1 }),
      'mainMerge feature',
      'featurefeature work',
      'v1base',
    ]);
    expect(r[1].querySelector('.git-ref.current')!.textContent).toBe('main');
    // The merge opens a second lane.
    expect(r[1].querySelectorAll('path').length).toBeGreaterThanOrEqual(2);
  });

  it('shows a commit’s details and compares two commits', async () => {
    await act(async () => rows()[2].click());
    await flush();
    expect(shows[0].get('rev')).toBe('f1');
    expect(host.querySelector('.git-detail-message')!.textContent).toBe('feature work\n\nbody');
    expect(host.querySelector('.git-detail-files')!.textContent).toContain('x.go');
    await act(async () => rows()[3].dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true })));
    await flush();
    const last = shows[shows.length - 1];
    expect([last.get('rev'), last.get('rev2')]).toEqual(['b1', 'f1']);
  });

  // A page of another filter's list, asked before the filter changed, is
  // dropped: the new filter's rows have none of its commits, and no hash
  // twice.
  it("drops a page of the previous filter's list", async () => {
    let release: (() => void) | undefined;
    const refs = [
      { name: 'refs/heads/main', hash: 'm1' },
      { name: 'refs/heads/feature', hash: 'f1' },
    ];
    logImpl = async (q) => {
      const skip = Number(q.get('skip') ?? 0);
      if (q.get('branch') === 'refs/heads/feature')
        return new Response(
          JSON.stringify({ commits: [commit('f1', 20, 'feature work', 'b1')], more: false, refs, head: 'm1', branch: 'main' }),
        );
      if (skip === 0)
        return new Response(
          JSON.stringify({
            commits: [commit('m1', 30, 'Merge', 'b1', 'f1'), commit('f1', 20, 'feature work', 'b1')],
            more: true,
            refs,
            head: 'm1',
            branch: 'main',
          }),
        );
      const body = JSON.stringify({ commits: [commit('b1', 10, 'base'), commit('x0', 5, 'old main')], more: false });
      await new Promise<void>((r) => (release = r));
      return new Response(body);
    };
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () =>
      root.render(
        createElement(GraphPane, { m: 'm', pane: 'view:g', view: { id: 'g', plugin: 'git', kind: 'graph', repo: ROOT }, focused: true }),
      ),
    );
    await flush();
    expect(release).toBeDefined();
    await act(async () => host.querySelector<HTMLButtonElement>('.git-graph-filter')!.click());
    await act(async () => pickerRow('feature').click());
    await flush();
    await act(async () => release!());
    await flush();
    expect(rows().map((r) => r.querySelector('.git-graph-hash')!.textContent)).toEqual(['', 'f1']);
  });

  it('cherry-picks and creates branches from the commit’s menu', async () => {
    await act(async () => rows()[2].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 1, clientY: 1 })));
    const items = (useMenu.getState().menu?.entries ?? []).filter(isItem);
    expect(items.map((i) => i.label)).toContain(t('git.branch.createHere'));
    await act(async () => items.find((i) => i.label === t('git.graph.cherryPick'))!.run!());
    await flush();
    expect(posts[0]).toEqual({ action: 'cherryPick', body: { rev: 'f1', repo: ROOT } });
  });

  // The filter: several branches and tags (their full names) from a
  // searchable list, none for every branch, kept per repository.
  it('shows the history of the branches chosen, remembered', async () => {
    await act(async () => host.querySelector<HTMLButtonElement>('.git-graph-filter')!.click());
    expect([...document.querySelectorAll('.picker-group')].map((g) => g.textContent)).toEqual([t('git.pick.branches'), t('git.pick.tags')]);
    await act(async () => pickerRow('feature').click());
    await act(async () => pickerRow('v1').click());
    await flush();
    expect(logs[logs.length - 1].getAll('branch')).toEqual(['refs/heads/feature', 'refs/tags/v1']);
    expect(loadPref(filterKey('m', ROOT), [])).toEqual(['refs/heads/feature', 'refs/tags/v1']);
    // Working-tree uncommitted changes stay visible at the top even with a branch filter active.
    expect(rows()[0].querySelector('.git-graph-desc')!.textContent).toBe(t('git.graph.uncommitted', { n: 1 }));
    expect(rows()[1].querySelector('.git-graph-desc')!.textContent).toBe('mainMerge feature');
    await mount();
    expect(logs[logs.length - 1].getAll('branch')).toEqual(['refs/heads/feature', 'refs/tags/v1']);
    expect(host.querySelector('.git-graph-filter')!.textContent).toBe(t('picker.selected', { count: 2 }));
  });

  it('filters from a branch’s badge', async () => {
    const badgeMenu = async (name: string) => {
      const badge = [...host.querySelectorAll<HTMLElement>('.git-ref')].find((b) => b.textContent === name)!;
      await act(async () => badge.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 1, clientY: 1 })));
      return (useMenu.getState().menu?.entries ?? []).filter(isItem);
    };
    let items = await badgeMenu('feature');
    // With every branch shown, adding one is not offered (it would show it only).
    expect(items.find((i) => i.label === t('git.graph.addToFilter'))?.disabled).toBe(true);
    await act(async () => items.find((i) => i.label === t('git.graph.showOnly'))!.run!());
    await flush();
    expect(logs[logs.length - 1].getAll('branch')).toEqual(['refs/heads/feature']);
    items = await badgeMenu('main');
    await act(async () => items.find((i) => i.label === t('git.graph.addToFilter'))!.run!());
    await flush();
    expect(logs[logs.length - 1].getAll('branch')).toEqual(['refs/heads/feature', 'refs/heads/main']);
    items = await badgeMenu('feature');
    await act(async () => items.find((i) => i.label === t('git.graph.removeFromFilter'))!.run!());
    await flush();
    expect(logs[logs.length - 1].getAll('branch')).toEqual(['refs/heads/main']);
  });

  it('reads pages of the size the settings give', async () => {
    await act(async () =>
      useSettings.setState((st) => ({ values: { ...st.values, 'git.graphPageSize': { value: 100, source: 'global' } } })),
    );
    try {
      await mount();
      expect(logs[logs.length - 1].get('limit')).toBe('100');
    } finally {
      await act(async () =>
        useSettings.setState((st) => ({ values: { ...st.values, 'git.graphPageSize': { value: 300, source: 'global' } } })),
      );
    }
  });

  // The search is the app's find bar (the find key), with its count;
  // nothing of it is drawn until it opens, and it goes as it closes.
  it('finds commits with the find bar: its count, its steps, and closing it', async () => {
    const btn = host.querySelector<HTMLButtonElement>('.git-graph-filter')!;
    btn.focus();
    const target = activeFindTarget();
    expect(target?.id).toBe(paneFindKey('m', 'view:g'));
    expect(host.querySelector('.find-bar')).toBeNull();

    await act(async () => target!.open('feature'));
    const input = host.querySelector<HTMLInputElement>('.find-bar .find-input')!;
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('feature');
    const count = () => host.querySelector('.find-bar .find-count')?.textContent;
    expect(count()).toBe(t('find.count', { n: 1, total: 2 }));
    expect(rows().filter((r) => r.classList.contains('dim')).length).toBeGreaterThan(0);

    await act(async () => target!.next?.());
    expect(count()).toBe(t('find.count', { n: 2, total: 2 }));

    await act(async () => target!.previous?.());
    expect(count()).toBe(t('find.count', { n: 1, total: 2 }));

    await act(async () => target!.close?.());
    expect(host.querySelector('.find-bar')).toBeNull();
    expect(rows().some((r) => r.classList.contains('dim'))).toBe(false);
  });

  it('opens the find bar from its header button', async () => {
    await act(async () => host.querySelector<HTMLButtonElement>('[data-action="git.graph.find"]')!.click());
    expect(document.activeElement).toBe(host.querySelector('.find-bar .find-input'));
  });

  it('keeps stashes reachable via toolbar indicator and uncommitted row visible when branch filter excludes HEAD and stash base', async () => {
    const stashOnMain = { index: 0, hash: 's0'.repeat(20), base: 'm1', date: 35, message: 'WIP on main' };
    const stashOnFeature = { index: 1, hash: 's1'.repeat(20), base: 'f1', date: 25, message: 'WIP on feature' };
    const refs = [
      { name: 'refs/heads/main', hash: 'm1' },
      { name: 'refs/heads/feature', hash: 'f1' },
    ];
    logImpl = async (q) => {
      const branches = q.getAll('branch');
      const filtered = branches.includes('refs/heads/feature');
      return new Response(
        JSON.stringify({
          commits: filtered
            ? [commit('f1', 20, 'feature work', 'b1'), commit('b1', 10, 'base')]
            : [commit('m1', 30, 'Merge feature', 'b1', 'f1'), commit('f1', 20, 'feature work', 'b1'), commit('b1', 10, 'base')],
          more: false,
          refs,
          stashes: [stashOnMain, stashOnFeature],
          head: 'm1',
          branch: 'main',
        }),
      );
    };
    savePref(filterKey('m', ROOT), ['refs/heads/feature']);
    await mount();

    // Uncommitted row stays at top (standalone since HEAD m1 is filtered out), and feature stash stays in graph.
    const descs = rows().map((r) => r.querySelector('.git-graph-desc')!.textContent);
    expect(descs[0]).toBe(t('git.graph.uncommitted', { n: 1 }));
    expect(descs.some((d) => d?.includes('stash@{1}'))).toBe(true);
    expect(descs.some((d) => d?.includes('stash@{0}'))).toBe(false);

    // Toolbar stash indicator highlights filtered stashes and lets user act on all stashes or clear filter.
    const stashBtn = host.querySelector<HTMLButtonElement>('[data-action="git.graph.stashes"]')!;
    expect(stashBtn).not.toBeNull();
    expect(stashBtn.textContent).toContain(t('git.graph.stashes', { n: 2 }));

    await act(async () => stashBtn.click());
    const entries = (useMenu.getState().menu?.entries ?? []).filter(isItem);
    expect(entries.map((e) => e.label)).toEqual(['stash@{0}: WIP on main', 'stash@{1}: WIP on feature', t('git.graph.showAllBranches')]);
    // Show All Branches says how many the filter hides.
    expect(entries[2].hint).toBe(t('git.graph.stashesFiltered', { shown: 1, hidden: 1 }));
    // Applying the out-of-filter stash works directly from its submenu.
    const mainStashActions = (entries[0].submenu ?? []).filter(isItem);
    await act(async () => mainStashActions.find((a) => a.label === t('git.stash.apply'))!.run!());
    await flush();
    expect(posts[0]).toEqual({ action: 'stashApply', body: { index: 0, hash: stashOnMain.hash, repo: ROOT } });

    // Clicking "Show All Branches" clears the filter and reveals stash@{0} in the graph.
    await act(async () => stashBtn.click());
    const clearItem = (useMenu.getState().menu?.entries ?? []).filter(isItem).find((e) => e.label === t('git.graph.showAllBranches'))!;
    await act(async () => clearItem.run!());
    await flush();
    expect(loadPref(filterKey('m', ROOT), [])).toEqual([]);
    expect(rows().some((r) => r.querySelector('.git-graph-desc')!.textContent?.includes('stash@{0}'))).toBe(true);
  });

  it('collapses crowded commit refs into an interactive +N overflow menu with full ref actions', async () => {
    logImpl = async () =>
      new Response(
        JSON.stringify({
          commits: [commit('m1', 30, 'Release commit')],
          more: false,
          refs: [
            { name: 'refs/heads/main', hash: 'm1' },
            { name: 'refs/heads/release', hash: 'm1' },
            { name: 'refs/remotes/origin/main', hash: 'm1' },
            { name: 'refs/tags/v1.0', hash: 'm1' },
            { name: 'refs/tags/v1.1', hash: 'm1' },
          ],
          stashes: [],
          head: 'm1',
          branch: 'main',
        }),
      );
    await mount();

    const moreBtn = host.querySelector<HTMLButtonElement>('.git-ref-more')!;
    expect(moreBtn).not.toBeNull();
    expect(moreBtn.textContent).toBe('+2');

    await act(async () => moreBtn.click());
    const items = (useMenu.getState().menu?.entries ?? []).filter(isItem);
    expect(items.map((i) => i.label)).toEqual(['main', 'release', 'origin/main', 'v1.0', 'v1.1']);
    // Filter or act on an overflowed tag directly via its submenu.
    const tagActions = (items[4].submenu ?? []).filter(isItem);
    await act(async () => tagActions.find((a) => a.label === t('git.graph.showOnly'))!.run!());
    await flush();
    expect(logs.at(-1)!.getAll('branch')).toEqual(['refs/tags/v1.1']);
  });
});
