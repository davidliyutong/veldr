// What Git's objects give an agent they are handed to (git/context.ts): a
// change's unified diff with its hunks' line numbers (a new file, a
// deleted one, nothing left to differ, a binary side), and a commit's
// hash, author, message and files with their counts.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ blob: vi.fn(), show: vi.fn() }));
vi.mock('../api', async (orig) => {
  const real = await orig<typeof import('../api')>();
  return { ...real, gitApi: { ...real.gitApi, blob: api.blob, show: api.show } };
});

import { t } from '@host/i18n';
import { gitContext, unifiedDiff } from '../context';

const o = { target: 'm', signal: new AbortController().signal };
const blob = (text: string | null, extra: Record<string, unknown> = {}) => ({
  exists: text !== null,
  text: text ?? '',
  size: text?.length ?? 0,
  ...extra,
});

beforeEach(() => {
  api.blob.mockReset();
  api.show.mockReset();
});

describe('a unified diff', () => {
  it('numbers each hunk on both sides, with three lines around a change', () => {
    const before = Array.from({ length: 10 }, (_, i) => `l${i + 1}`).join('\n');
    const after = before.replace('l5', 'L5');
    expect(unifiedDiff('a.txt', before, after)).toBe(
      ['--- a/a.txt', '+++ b/a.txt', '@@ -2,7 +2,7 @@', ' l2', ' l3', ' l4', '-l5', '+L5', ' l6', ' l7', ' l8'].join('\n'),
    );
  });

  it('writes a new file and a deleted one from /dev/null, and nothing for no change', () => {
    expect(unifiedDiff('n.txt', null, 'a\nb')).toBe(['--- /dev/null', '+++ b/n.txt', '@@ -0,0 +1,2 @@', '+a', '+b'].join('\n'));
    expect(unifiedDiff('d.txt', 'x', null)).toBe(['--- a/d.txt', '+++ /dev/null', '@@ -1,1 +0,0 @@', '-x'].join('\n'));
    expect(unifiedDiff('s.txt', 'same', 'same')).toBe('');
  });
});

describe('a change handed to an agent', () => {
  it('is its diff, from the index to the working tree when not staged', async () => {
    api.blob.mockImplementation(async (_m, _r, _p, source: string) => blob(source === 'index' ? 'old\n' : 'new\n'));
    const part = await gitContext.gitChange!.read({ kind: 'gitChange', m: 'm', repo: '/r', path: 'f.txt', staged: false }, o);
    expect(api.blob.mock.calls.map((c) => c[3])).toEqual(['index', 'worktree']);
    expect(part?.text).toBe(
      [
        t('git.context.change', { path: '`f.txt`', repo: '`/r`' }),
        '```diff',
        '--- a/f.txt',
        '+++ b/f.txt',
        '@@ -1,1 +1,1 @@',
        '-old',
        '+new',
        '```',
      ].join('\n'),
    );
  });

  it('is HEAD to the index when staged; a binary side or no difference says so', async () => {
    api.blob.mockResolvedValue(blob('x', { binary: true }));
    const ref = { kind: 'gitChange' as const, m: 'gpu', repo: '/r', path: 'img.png', staged: true };
    const part = await gitContext.gitChange!.read(ref, o);
    expect(api.blob.mock.calls.map((c) => c[3])).toEqual(['head', 'index']);
    expect(part?.text).toContain(t('git.context.binary'));
    expect(part?.text).toContain(t('git.context.at', { what: '`/r`', machine: 'gpu' }));
    api.blob.mockResolvedValue(blob('same'));
    expect((await gitContext.gitChange!.read(ref, o))?.text).toContain(t('git.context.same'));
  });
});

describe('a commit handed to an agent', () => {
  it('is its hash, author, message and files with their counts', async () => {
    api.show.mockResolvedValue({
      base: 'p',
      target: 'abcdef1234',
      commit: { hash: 'abcdef1234', parents: ['p'], author: 'Ann', email: 'a@x', date: 0, subject: 'Fix', message: 'Fix\n\nthe bug\n' },
      files: [
        { path: 'a.ts', status: 'M', added: 2, deleted: 1 },
        { path: 'b.ts', status: 'A', added: 5, deleted: 0 },
      ],
    });
    const part = await gitContext.commit!.read({ kind: 'commit', m: 'm', repo: '/r', hash: 'abcdef1234' }, o);
    expect(part?.text).toBe(
      [
        t('git.context.commit', { hash: '`abcdef1`', repo: '`/r`' }),
        t('git.context.author', { author: 'Ann <a@x>', date: '1970-01-01T00:00:00.000Z' }),
        '```\nFix\n\nthe bug\n```',
        t('git.context.files', { n: 2, added: 7, deleted: 1 }),
        '```\nM a.ts (+2 −1)\nA b.ts (+5 −0)\n```',
      ].join('\n'),
    );
  });

  it('uses a longer code fence when a commit message holds triple backticks', async () => {
    api.show.mockResolvedValue({
      base: 'p',
      target: 'abcdef1234',
      commit: {
        hash: 'abcdef1234',
        parents: ['p'],
        author: 'Ann',
        email: 'a@x',
        date: 0,
        subject: 'Docs',
        message: 'Example:\n```ts\n1\n```\n',
      },
      files: [],
    });
    const part = await gitContext.commit!.read({ kind: 'commit', m: 'm', repo: '/r', hash: 'abcdef1234' }, o);
    expect(part?.text).toContain('````\nExample:\n```ts\n1\n```\n````');
  });
});
