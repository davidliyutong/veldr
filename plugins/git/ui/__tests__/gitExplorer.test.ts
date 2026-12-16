// @vitest-environment jsdom
//
// The Git plugin's colors for folders of many repositories in the file
// explorer (plugins/git/follow.ts, summaries.ts, decorations.ts) with the
// hub's routes stubbed and time faked: a folder in no repository has the
// repositories below it found (repos); those shown only as collapsed rows
// have their changes counted in batches (summaries) and color their rows,
// again every SUMMARY_MS and on the explorer's Refresh; one shown expanded
// is watched instead; an agent of an earlier release, without these reads,
// leaves the explorer as it was; a search cut short says so under the rows.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';

vi.mock('../../../../renderer/src/lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true } }));
vi.mock('../../../../renderer/src/editor/monaco', () => ({ createEditor: vi.fn(), createDiffEditor: vi.fn(), loadMonaco: vi.fn() }));

import { withPlugins, withService } from '@test/plugins';
import { explorerRefreshed, fileDecorationsApi, useShownDirs, useTreeNotes } from '../../../files/ui/decorations';
import { FileDecorationsService } from '../../../../renderer/src/plugin-host/platform';
import { useTree } from '../../../files/ui/tree';
import { gitPlugin } from '..';
import { gitDecorations, MARK_COLOR } from '../decorations';
import { forgetRepos, useGit } from '../state';
import { followedSummaries, MAX_SUMMARY_BATCH, SUMMARY_MS } from '../summaries';
import type { Summary } from '../api';

withPlugins([gitPlugin]);
withService(FileDecorationsService, fileDecorationsApi);

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const show = (dirs: string[]) => act(async () => useShownDirs.setState({ m: 'm', dirs }));

describe('folders of repositories in the explorer', () => {
  /** The repositories below each folder in none, as repos answers. */
  let below: Record<string, { repos: string[]; truncated?: boolean }>;
  /** Each repository's counts, by name. */
  let counts: Record<string, Partial<Summary>>;
  /** Codes the reads fail with (an agent of an earlier release). */
  let fail: Record<string, { code: string; message: string } | undefined>;
  const calls: Array<{ action: string; q: URLSearchParams; repos?: string[] }> = [];
  const of = (action: string) => calls.filter((c) => c.action === action);

  beforeEach(() => {
    vi.useFakeTimers();
    forgetRepos();
    useGit.setState({ repos: {} });
    useTree.setState({ m: 'm', root: '/p', hidden: false, exclude: [] });
    below = {};
    counts = {};
    fail = {};
    calls.length = 0;
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://x');
      const action = url.pathname.split('/').pop()!;
      const body = init?.body ? (JSON.parse(String(init.body)) as { repos?: string[] }) : undefined;
      calls.push({ action, q: url.searchParams, repos: body?.repos });
      const f = fail[action];
      if (f) return json({ error: f.code, message: f.message }, f.code === 'not_found' ? 404 : 400);
      switch (action) {
        case 'repo': {
          // /p is in no repository; /p/<name> and below are in /p/<name>.
          const p = url.searchParams.get('path')!;
          const m = /^\/p\/[^/]+/.exec(p);
          if (!m) return json({ error: 'not_a_repo', message: 'no' }, 400);
          return json({ root: m[0], ahead: 0, behind: 0, remotes: [] });
        }
        case 'repos':
          return json(below[url.searchParams.get('dir')!] ?? { repos: [] });
        case 'summaries':
          return json(
            body!.repos!.map((repo) => ({ repo, staged: 0, unstaged: 0, untracked: 0, conflicted: 0, ...counts[repo.split('/').pop()!] })),
          );
        case 'watch':
          return json({ token: 't', refs: 'r', config: 'c' });
        case 'status':
          return json({ branch: 'main', ahead: 0, behind: 0, files: [{ path: 'x.txt', x: '.', y: 'M', kind: 'changed' }] });
      }
      return json({});
    });
  });
  afterEach(async () => {
    await show([]);
    await act(async () => useShownDirs.setState({ m: undefined, dirs: [] }));
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('finds the repositories below a folder in none and colors their collapsed rows from their changes counted', async () => {
    below['/p'] = { repos: ['/p/a', '/p/b', '/p/c', '/p/clean', '/p/group/deep'] };
    counts = { a: { unstaged: 2 }, b: { conflicted: 1, staged: 1 }, c: { untracked: 3 }, deep: { staged: 1 } };
    await show(['/p']);
    await advance(100);
    expect(of('repos').map((c) => [c.q.get('dir'), c.q.get('hidden')])).toEqual([['/p', null]]);
    expect(of('summaries').map((c) => c.repos)).toEqual([['/p/a', '/p/b', '/p/c', '/p/clean', '/p/group/deep']]);
    // Counted, not watched.
    expect(of('status')).toEqual([]);
    const d = gitDecorations('m', '/p')!;
    expect(d.a).toMatchObject({ color: MARK_COLOR.modified, badge: '•' });
    expect(d.b).toMatchObject({ color: MARK_COLOR.conflict, badge: '•' });
    expect(d.c).toMatchObject({ color: MARK_COLOR.untracked, badge: '•' });
    expect(d.group).toMatchObject({ color: MARK_COLOR.modified, badge: '•' });
    expect(d.clean).toBeUndefined();
    expect(useTreeNotes.getState().notes.git).toBeUndefined();

    // Counted again every SUMMARY_MS, the search kept as long.
    counts.a = {};
    await advance(SUMMARY_MS);
    expect(of('summaries')).toHaveLength(2);
    expect(gitDecorations('m', '/p')!.a).toBeUndefined();
    expect(of('repos')).toHaveLength(1);
    // The explorer's Refresh searches and counts again at once.
    await act(async () => explorerRefreshed());
    await advance(100);
    expect(of('repos')).toHaveLength(2);
    expect(of('summaries')).toHaveLength(3);
  });

  it('watches a repository shown expanded, counts in batches, leaves hidden and excluded rows out', async () => {
    const many = Array.from({ length: MAX_SUMMARY_BATCH + 6 }, (_, i) => `/p/r${String(i).padStart(2, '0')}`);
    below['/p'] = { repos: [...many, '/p/.dots/x', '/p/skipme'] };
    useTree.setState({ exclude: ['skipme'] });
    await show(['/p']);
    await advance(100);
    const asked = of('summaries').map((c) => c.repos!);
    expect(asked.map((b) => b.length)).toEqual([MAX_SUMMARY_BATCH, 6]);
    expect(asked.flat()).toEqual(many);
    // r00 expanded: its own lease watches it; it is counted no more.
    calls.length = 0;
    await show(['/p', '/p/r00']);
    await advance(100);
    expect(of('status').map((c) => c.q.get('repo'))).toEqual(['/p/r00']);
    expect(followedSummaries().repos).not.toContain('/p/r00');
    expect(followedSummaries().repos).toHaveLength(many.length - 1);
    // Dot directories shown: searched below again with them.
    calls.length = 0;
    await act(async () => useTree.setState({ hidden: true }));
    await advance(100);
    expect(of('repos').map((c) => c.q.get('hidden'))).toEqual(['1']);
  });

  it('counts nothing while the page is hidden, and at once when it is shown again', async () => {
    below['/p'] = { repos: ['/p/a'] };
    let state: DocumentVisibilityState = 'hidden';
    const looks = vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => state);
    await show(['/p']);
    await advance(10_000);
    expect(of('summaries')).toEqual([]);
    // Waiting, not polling.
    expect(looks.mock.calls.length).toBeLessThan(5);
    state = 'visible';
    await act(async () => void document.dispatchEvent(new Event('visibilitychange')));
    await advance(100);
    expect(of('summaries')).toHaveLength(1);
    looks.mockRestore();
  });

  it('says under the rows that a search stopped at its bounds', async () => {
    below['/p'] = { repos: ['/p/a', '/p/b'], truncated: true };
    await show(['/p']);
    await advance(100);
    expect(useTreeNotes.getState().notes.git).toContain('2');
    expect(useTreeNotes.getState().notes.git).toContain('p');
    await show([]);
    await advance(0);
    expect(useTreeNotes.getState().notes.git).toBeUndefined();
  });

  it('keeps the explorer as it was with an agent of an earlier release', async () => {
    const unknown = (action: string) => ({ code: 'bad_params', message: `unknown action "${action}"` });
    // Without repos: nothing below a folder in none, and that is remembered.
    fail.repos = unknown('repos');
    await show(['/p']);
    await advance(100);
    expect(of('repos')).toHaveLength(1);
    expect(gitDecorations('m', '/p')).toBeUndefined();
    await show(['/q']);
    await advance(100);
    expect(of('repos')).toHaveLength(1);

    // Without summaries: the repositories nested in a shown one are
    // watched, as before.
    fail = { summaries: unknown('summaries') };
    forgetRepos();
    calls.length = 0;
    vi.stubGlobal(
      'fetch',
      ((orig) => async (input: string, init?: RequestInit) => {
        const url = new URL(input, 'http://x');
        if (url.pathname.endsWith('/repo') && url.searchParams.get('path') === '/p/a')
          return json({ root: '/p/a', ahead: 0, behind: 0, remotes: [], nested: ['/p/a/libs/sub'] });
        return orig(input, init);
      })(globalThis.fetch as (input: string, init?: RequestInit) => Promise<Response>),
    );
    await show(['/p/a']);
    await advance(100);
    expect(of('summaries')).toHaveLength(1);
    await advance(100);
    expect(of('status').map((c) => c.q.get('repo'))).toEqual(expect.arrayContaining(['/p/a', '/p/a/libs/sub']));
  });

  it('prefers the newer of a repository’s status and its changes counted', async () => {
    below['/p'] = { repos: ['/p/a'] };
    counts = { a: {} };
    // A status read earlier (the repository was shown expanded before).
    useGit.setState({
      repos: {
        'm\u0000/p/a': {
          version: 0,
          refs: 0,
          readAt: Date.now(),
          status: { ahead: 0, behind: 0, files: [{ path: 'f', x: '.', y: 'M', kind: 'changed' }] },
        },
      },
    });
    expect(gitDecorations('m', '/p')!.a).toMatchObject({ color: MARK_COLOR.modified });
    await advance(1);
    await show(['/p']);
    await advance(100);
    expect(of('summaries')).toHaveLength(1);
    expect(gitDecorations('m', '/p')?.a).toBeUndefined();
  });
});
