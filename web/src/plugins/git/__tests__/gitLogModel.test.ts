// @vitest-environment jsdom
//
// Shared Git log model (plugins/git/logModel.ts): paging, commit deduplication,
// ref-badge splitting & overflow menu construction, and abortable paged fetches.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../../../lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true } }));

import { isItem } from '../../../contextMenu';
import { t } from '../../../i18n';
import {
  appendCommits,
  badgeKindLabel,
  badgeRef,
  badgeSummary,
  newPaging,
  refOverflowEntries,
  RETRY_MORE_MS,
  splitBadges,
  useGitLog,
  type GitLogModel,
  type UseGitLogOptions,
} from '../logModel';
import type { Badge } from '../shared';
import { settle } from '../../../__tests__/fakeTerms';

const commit = (hash: string, ...parents: string[]) => ({
  hash,
  parents,
  author: 'Ann',
  email: 'a@x',
  date: 100,
  subject: `commit ${hash}`,
});

describe('logModel pure helpers', () => {
  it('splits ref badges cleanly into visible and overflow slices', () => {
    const badges: Badge[] = [
      { kind: 'branch', name: 'main', current: true },
      { kind: 'branch', name: 'dev' },
      { kind: 'remote', name: 'origin/main' },
      { kind: 'tag', name: 'v1.0' },
    ];
    expect(splitBadges(badges, 2)).toEqual({
      visible: badges.slice(0, 2),
      overflow: badges.slice(2),
    });
    expect(splitBadges(badges, 4)).toEqual({ visible: badges, overflow: [] });
    expect(badgeSummary(badges)).toBe('main, dev, origin/main, v1.0');
  });

  it('maps badges to full refs and localized kind labels', () => {
    expect(badgeRef({ kind: 'branch', name: 'main' })).toBe('refs/heads/main');
    expect(badgeRef({ kind: 'remote', name: 'origin/main' })).toBe('refs/remotes/origin/main');
    expect(badgeRef({ kind: 'tag', name: 'v1' })).toBe('refs/tags/v1');
    expect(badgeRef({ kind: 'head', name: 'HEAD' })).toBeUndefined();
    expect(badgeKindLabel({ kind: 'branch', name: 'main' })).toBe(t('git.refs.branch'));
    expect(badgeKindLabel({ kind: 'remote', name: 'origin/main' })).toBe(t('git.refs.remote'));
    expect(badgeKindLabel({ kind: 'tag', name: 'v1' })).toBe(t('git.refs.tag'));
    expect(badgeKindLabel({ kind: 'head', name: 'HEAD' })).toBe(t('git.refs.head'));
  });

  it('builds overflow menu entries with submenus for all refs', () => {
    const badges: Badge[] = [
      { kind: 'branch', name: 'main', current: true },
      { kind: 'tag', name: 'v1' },
    ];
    const ran: string[] = [];
    const entries = refOverflowEntries(badges, {
      actionsFor: (b) => [{ label: `act:${b.name}`, run: () => ran.push(b.name) }],
    });
    const items = entries.filter(isItem);
    expect(items.map((i) => [i.label, i.hint])).toEqual([
      ['main', 'HEAD'],
      ['v1', t('git.refs.tag')],
    ]);
    const sub = items[1].submenu?.filter(isItem) ?? [];
    expect(sub[0].label).toBe('act:v1');
    sub[0].run?.();
    expect(ran).toEqual(['v1']);
  });

  it('deduplicates commits across overlapping pages without mutating input', () => {
    expect(newPaging()).toEqual({ next: 0, ready: false, loading: false, failed: false });
    const have = [commit('c3', 'c2'), commit('c2', 'c1')];
    const merged = appendCommits(have, [commit('c2', 'c1'), commit('c1'), commit('c1'), commit('c0')]);
    expect(merged.map((c) => c.hash)).toEqual(['c3', 'c2', 'c1', 'c0']);
    expect(have.map((c) => c.hash)).toEqual(['c3', 'c2']);
  });
});

describe('useGitLog', () => {
  let host: HTMLDivElement;
  let root: Root;
  let latest: GitLogModel | undefined;
  const requests: Array<{ q: URLSearchParams; signal?: AbortSignal | null }> = [];
  let handler: (q: URLSearchParams, signal?: AbortSignal | null) => Promise<Response>;

  const flush = async () => {
    for (let i = 0; i < 4; i++) await act(async () => settle());
  };

  function Harness(props: UseGitLogOptions) {
    latest = useGitLog(props);
    return null;
  }

  const render = async (props: UseGitLogOptions) => {
    await act(async () => root.render(createElement(Harness, props)));
    await flush();
  };

  beforeEach(() => {
    latest = undefined;
    requests.length = 0;
    handler = async (q) => {
      const skip = Number(q.get('skip') ?? 0);
      if (skip === 0) {
        return new Response(
          JSON.stringify({
            commits: [commit('c2', 'c1')],
            more: true,
            refs: [{ name: 'refs/heads/main', hash: 'c2' }],
            stashes: [],
            head: 'c2',
            branch: 'main',
          }),
        );
      }
      return new Response(JSON.stringify({ commits: [commit('c1')], more: false }));
    };
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://x');
      requests.push({ q: url.searchParams, signal: init?.signal });
      return handler(url.searchParams, init?.signal);
    });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it('loads pages, aborts stale requests on scope change, and preserves loaded count on version refresh', async () => {
    const scopeChanges = vi.fn();
    await render({ m: 'm', repo: '/r', version: 1, pageSize: 1, scopeKey: 'all', fetchRemotes: true, onScopeChange: scopeChanges });
    expect(latest?.loaded).toBe(true);
    expect(latest?.commits.map((c) => c.hash)).toEqual(['c2']);
    expect(latest?.badges.get('c2')?.map((b) => b.name)).toEqual(['main']);
    expect(scopeChanges).not.toHaveBeenCalled();

    // Load page 2.
    await act(async () => latest!.loadMore());
    await flush();
    expect(latest?.commits.map((c) => c.hash)).toEqual(['c2', 'c1']);
    expect(latest?.more).toBe(false);

    // Version bump reloads up to the 2 commits already loaded.
    await render({ m: 'm', repo: '/r', version: 2, pageSize: 1, scopeKey: 'all', fetchRemotes: true, onScopeChange: scopeChanges });
    expect(requests.at(-1)!.q.get('limit')).toBe('2');
    expect(scopeChanges).not.toHaveBeenCalled();

    // Scope change resets limit to pageSize and aborts any in-flight request.
    handler = (_q, signal) =>
      new Promise<Response>((_res, rej) => {
        signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')), { once: true });
      });
    await render({ m: 'm', repo: '/r', version: 2, pageSize: 1, scopeKey: 'branch:dev', branches: ['dev'], onScopeChange: scopeChanges });
    expect(scopeChanges).toHaveBeenCalledTimes(1);
    const inFlight = requests.at(-1)!;
    expect(inFlight.q.get('limit')).toBe('1');
    expect(inFlight.signal?.aborted).toBe(false);

    await act(async () => root.unmount());
    expect(inFlight.signal?.aborted).toBe(true);
    root = createRoot(host);
  });

  it('handles bad_ref cleanly via onBadRef callback', async () => {
    handler = async () => new Response(JSON.stringify({ error: 'bad_ref', message: 'HEAD is not a commit' }), { status: 400 });
    await render({
      m: 'm',
      repo: '/r',
      version: 1,
      pageSize: 50,
      scopeKey: 'current',
      branches: ['HEAD'],
      onBadRef: () => 'empty',
    });
    expect(latest?.loaded).toBe(true);
    expect(latest?.commits).toEqual([]);
    expect(latest?.error).toBeUndefined();
  });

  it('recovers loadMore pagination after RETRY_MORE_MS cooldown following a transient failure', async () => {
    let now = 10_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      await render({ m: 'm', repo: '/r', version: 1, pageSize: 1, scopeKey: 'all' });
      expect(latest?.commits.map((c) => c.hash)).toEqual(['c2']);

      let failMore = true;
      const orig = handler;
      handler = async (q, sig) => {
        if (Number(q.get('skip') ?? 0) > 0 && failMore) {
          return new Response(JSON.stringify({ error: 'busy', message: 'busy' }), { status: 503 });
        }
        return orig(q, sig);
      };

      await act(async () => latest!.loadMore());
      await flush();
      expect(latest?.error).toBeDefined();
      expect(latest?.commits.map((c) => c.hash)).toEqual(['c2']);

      // Immediate retry within cooldown is suppressed.
      const beforeCooldown = requests.length;
      await act(async () => latest!.loadMore());
      expect(requests.length).toBe(beforeCooldown);

      // After cooldown, retry succeeds and clears error.
      failMore = false;
      now += RETRY_MORE_MS + 10;
      await act(async () => latest!.loadMore());
      await flush();
      expect(latest?.error).toBeUndefined();
      expect(latest?.commits.map((c) => c.hash)).toEqual(['c2', 'c1']);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
