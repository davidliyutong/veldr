// @vitest-environment jsdom
//
// Discarding files (plugins/git/ops.ts discard): the panes that show them
// (diffs of the working tree, the explorer's editors) close once their
// changes are gone; those with unsaved text are asked about first, as
// closing them would.

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { setUnsaved } from '@host/panes';
import { useDetachedTabs } from '@host/detachedWindow';
import * as L from '@host/layout';
import { useDialog } from '@workspace/ui/dialogState';
import { discard, panesOfFiles } from '../ops';
import { useGit } from '../state';
import type { StatusFile } from '../api';
import { FakeHub, readyMachine, settle } from '@test/hub';

const ROOT = '/home/u/repo';
const diff = (id: string, path: string, mode = 'worktree') => ({ view: { id, plugin: 'git', kind: 'diff', repo: ROOT, path, mode } });
const editor = (id: string, path: string) => ({ view: { id, plugin: 'files', kind: 'editor', path } });
const pair = (a: unknown, b: unknown) => ({ split: 'horizontal', ratio: 0.5, children: [a, b] });

/** A workspace with three tabs: a.ts's diff and editor; its staged diff
 * and an untracked file's editor; another file's editor. */
const LAYOUT = {
  version: 2,
  workspaces: [
    {
      id: 'w',
      name: '',
      cwd: ROOT,
      tabs: [
        { root: pair(diff('d1', 'src/a.ts'), editor('e1', `${ROOT}/src/a.ts`)), focused: 'view:d1' },
        { root: pair(diff('d2', 'src/a.ts', 'staged'), editor('e2', `${ROOT}/notes/todo.md`)), focused: 'view:d2' },
        { root: editor('e3', `${ROOT}/other.txt`), focused: 'view:e3' },
      ],
      selected: 0,
    },
  ],
  selected: 0,
};

const files: StatusFile[] = [
  { path: 'src/a.ts', x: '.', y: 'M', kind: 'changed' },
  { path: 'notes/', x: '?', y: '?', kind: 'untracked' },
];

describe('discarding files', () => {
  let hub: FakeHub;
  let beforeReply: (() => void) | undefined;
  const posts: Array<{ action: string; body: Record<string, unknown> }> = [];
  const panes = () => hub.model.layout('m')!.workspaces.flatMap((ws) => ws.tabs.flatMap((tb) => L.tabPanes(tb)));
  const answer = async (ok: boolean, alt = false) => {
    await vi.waitFor(() => expect(useDialog.getState().current).toBeDefined());
    const req = useDialog.getState().current as { resolve(ok: boolean, checked?: boolean, alt?: boolean): void };
    useDialog.setState({ current: undefined });
    req.resolve(ok, false, alt);
    await settle();
  };

  const detach = (...panes: string[]) => useDetachedTabs.setState({ records: { win: { winId: 'win', m: 'm', panes } } });

  beforeEach(async () => {
    const previous = useDetachedTabs.getState();
    onTestFinished(() => useDetachedTabs.setState(previous));
    posts.length = 0;
    beforeReply = undefined;
    useGit.setState({ repos: {} });
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://x');
      const action = url.pathname.split('/').pop()!;
      if (init?.method === 'POST') posts.push({ action, body: JSON.parse(String(init.body)) });
      if (action === 'discard') beforeReply?.();
      if (action === 'status') return new Response(JSON.stringify({ ahead: 0, behind: 0, files: [] }));
      if (action === 'watch') return new Response(JSON.stringify({ token: 't' }));
      return new Response('{}');
    });
    hub = new FakeHub();
    hub.machine('m', [], JSON.parse(JSON.stringify(LAYOUT)));
    await hub.mount(readyMachine('m'));
    await settle();
  });
  afterEach(() => {
    setUnsaved('m', 'view:e1', undefined);
    vi.unstubAllGlobals();
  });

  it('finds the working tree diffs and editors of the files', () => {
    const layout = LAYOUT as unknown as L.Layout;
    expect(panesOfFiles(layout, ROOT, ['src/a.ts'])).toEqual(['view:d1', 'view:e1']);
    expect(panesOfFiles(layout, ROOT, ['notes/'])).toEqual(['view:e2']);
    expect(panesOfFiles(layout, '/elsewhere', ['src/a.ts'])).toEqual([]);
  });

  it.each([false, true])('closes the reviewed panes across windows after discard (second editor detached: %s)', async (detached) => {
    if (detached) detach('view:d2', 'view:e2');
    const done = discard('m', ROOT, files);
    await answer(true);
    expect(await done).toBe(true);
    expect(posts).toEqual([
      { action: 'discard', body: { paths: ['src/a.ts'], untracked: [], repo: ROOT } },
      { action: 'discard', body: { paths: [], untracked: ['notes/'], repo: ROOT } },
    ]);
    expect(panes()).toEqual(['view:d2', 'view:e3']);
  });

  it('asks about unsaved text first, as closing would', async () => {
    setUnsaved('m', 'view:e1', { name: 'a.ts', save: async () => true });
    // Cancel: nothing discarded, nothing closed.
    let done = discard('m', ROOT, files.slice(0, 1));
    await answer(true);
    await answer(false);
    expect(await done).toBe(false);
    expect(posts).toEqual([]);
    expect(panes()).toEqual(['view:d1', 'view:e1', 'view:d2', 'view:e2', 'view:e3']);
    // Don't Save: discarded and closed.
    done = discard('m', ROOT, files.slice(0, 1));
    await answer(true);
    await answer(false, true);
    expect(await done).toBe(true);
    expect(posts.map((p) => p.action)).toEqual(['discard']);
    expect(panes()).toEqual(['view:d2', 'view:e2', 'view:e3']);
  });

  it.each(['edited again', 'reused', 'detached'])('keeps a pane %s while discard was in flight', async (change) => {
    let revision = 0;
    if (change === 'edited again') setUnsaved('m', 'view:e1', { name: 'a.ts', revision: () => revision, save: async () => true });
    beforeReply = () => {
      if (change === 'edited again') revision++;
      else if (change === 'reused') hub.model.mutate('m', (l) => L.setViewFields(l, 'view:e1', { path: '/different' }));
      else detach('view:d1', 'view:e1');
    };
    const done = discard('m', ROOT, files.slice(0, 1));
    await answer(true);
    if (change === 'edited again') await answer(false, true);
    expect(await done).toBe(true);
    expect(posts.map((p) => p.action)).toEqual(['discard']);
    expect(panes()).toContain('view:e1');
  });

  it('closes nothing when the discard is not confirmed', async () => {
    const done = discard('m', ROOT, files);
    await answer(false);
    expect(await done).toBe(false);
    expect(posts).toEqual([]);
    expect(panes()).toHaveLength(5);
  });
});
