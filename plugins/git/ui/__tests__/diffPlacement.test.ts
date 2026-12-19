// @vitest-environment jsdom
import { expect, it } from 'vitest';
import * as L from '@host/layout';
import { terminalWorkspace } from '@test/hub';
import { openDiff } from '../ops';

it("opens Source Control's diffs in a tab, reused; the graph's beside the graph", async () => {
  const hub = await terminalWorkspace('a', 's1', 'w1', '/home/u/w1');
  const diffs = () => L.pluginViews(hub.model.layout('a')!.workspaces[0], 'git', 'diff').map(({ tab, view }) => [tab, view.path]);
  await openDiff('a', { repo: '/home/u/w1', path: 'a.go', mode: 'worktree' });
  await openDiff('a', { repo: '/home/u/w1', path: 'b.go', mode: 'worktree' });
  expect(diffs()).toEqual([[1, 'b.go']]);
  // A graph in a tab of its own; its files' diffs split beside it, and a
  // diff in another tab is not taken away to it.
  const graph = { id: 'g1', plugin: 'git', kind: 'graph', repo: '/home/u/w1' };
  hub.model.mutate('a', (l) => L.openPane(l, { view: graph }, 'w1'));
  await openDiff('a', { repo: '/home/u/w1', path: 'c.go', mode: 'commit', rev: 'abc' }, L.viewKey('g1'), { beside: true });
  await openDiff('a', { repo: '/home/u/w1', path: 'a.go', mode: 'worktree' }, L.viewKey('g1'), { beside: true });
  expect(diffs()).toEqual([
    [1, 'b.go'],
    [2, 'a.go'],
  ]);
  const tabs = hub.model.layout('a')!.workspaces[0].tabs;
  expect(tabs).toHaveLength(3);
  expect(L.tabPanes(tabs[0])).toEqual(['s1']);
  expect(L.tabPanes(tabs[2])[0]).toBe(L.viewKey('g1'));
});

it('a different comparison does not replace a pinned diff of the same index entry', async () => {
  const hub = await terminalWorkspace('a', 's1', 'w1', '/repo');
  const entry = { repo: '/repo', path: 'moved.txt', mode: 'staged' as const };
  const first = await openDiff('a', { ...entry, orig: 'first.txt' }, undefined, { own: true });
  const second = await openDiff('a', { ...entry, orig: 'other.txt' });
  expect(second).not.toBe(first);
  expect(L.pluginViews(hub.model.layout('a')!.workspaces[0], 'git', 'diff').map(({ view }) => view.orig)).toEqual([
    'first.txt',
    'other.txt',
  ]);
});
