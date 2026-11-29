import { describe, expect, test } from 'bun:test';
import type { Machine } from '#kernel/machines/machine.ts';
import { buildUnifiedDiff, collectStagedDiff, truncateUtf8 } from './commit.ts';

describe('buildUnifiedDiff & truncateUtf8', () => {
  test('emits unified hunks with context lines', () => {
    const before = 'line1\nline2\nold3\nline4\nline5\n';
    const after = 'line1\nline2\nnew3\nline4\nline5\n';
    const diff = buildUnifiedDiff(before, after, 'a/foo.ts', 'b/foo.ts');
    expect(diff).toContain('--- a/foo.ts');
    expect(diff).toContain('+++ b/foo.ts');
    expect(diff).toContain('-old3');
    expect(diff).toContain('+new3');
  });

  test('returns empty string when texts match', () => {
    expect(buildUnifiedDiff('a\nb\n', 'a\nb\n', 'a/x', 'b/x')).toBe('');
  });

  test('truncateUtf8 never splits multi-byte characters mid-sequence', () => {
    // 'a' (1B) + '中' (3B) + '😀' (4B) = 8 bytes
    const s = 'a中😀';
    expect(truncateUtf8(s, 1)).toBe('a');
    expect(truncateUtf8(s, 2)).toBe('a');
    expect(truncateUtf8(s, 3)).toBe('a');
    expect(truncateUtf8(s, 4)).toBe('a中');
    expect(truncateUtf8(s, 7)).toBe('a中');
    expect(truncateUtf8(s, 8)).toBe('a中😀');
    expect(truncateUtf8(s, 5)).not.toContain('\uFFFD');
  });
});

describe('collectStagedDiff', () => {
  test('reads only HEAD and index blobs for staged files, including renames and deletions, ignoring unstaged and unmerged', async () => {
    const called: Array<{ action: string; params: Record<string, unknown> }> = [];
    const ctx = {
      call: async (_m: Machine, _proto: unknown, action: string, params: Record<string, unknown>) => {
        called.push({ action, params });
        if (action === 'status') {
          return {
            branch: 'main',
            ahead: 0,
            behind: 0,
            files: [
              { path: 'staged.ts', x: 'M', y: 'M', kind: 'changed' },
              { path: 'unstaged-only.ts', x: '.', y: 'M', kind: 'changed' },
              { path: 'untracked.ts', x: '?', y: '?', kind: 'untracked' },
              { path: 'conflict.ts', x: 'U', y: 'U', kind: 'unmerged' },
              { path: 'conflict-both-added.ts', x: 'A', y: 'A', kind: 'unmerged' },
              { path: 'added.ts', x: 'A', y: '.', kind: 'changed' },
              { path: 'deleted.ts', x: 'D', y: '.', kind: 'changed' },
              { path: 'newname.ts', orig: 'oldname.ts', x: 'R', y: '.', kind: 'renamed' },
            ],
          };
        }
        if (action === 'diffStat') {
          return {
            worktree: { 'unstaged-only.ts': [5, 1] },
            staged: { 'staged.ts': [1, 1], 'added.ts': [2, 0], 'deleted.ts': [0, 1], 'newname.ts': [1, 1] },
          };
        }
        if (action === 'blob') {
          if (params.path === 'staged.ts' && params.source === 'head') return { exists: true, text: 'const x = 1;\n', size: 13 };
          if (params.path === 'staged.ts' && params.source === 'index') return { exists: true, text: 'const x = 2;\n', size: 13 };
          if (params.path === 'added.ts' && params.source === 'index') return { exists: true, text: 'export const y = 1;\n', size: 20 };
          if (params.path === 'deleted.ts' && params.source === 'head') return { exists: true, text: 'obsolete();\n', size: 12 };
          if (params.path === 'oldname.ts' && params.source === 'head') return { exists: true, text: 'const old = 1;\n', size: 15 };
          if (params.path === 'newname.ts' && params.source === 'index') return { exists: true, text: 'const renamed = 1;\n', size: 19 };
        }
        throw new Error(`unexpected call ${action} ${JSON.stringify(params)}`);
      },
    } as never;

    const payload = await collectStagedDiff(ctx, {} as Machine, '/repo', new AbortController().signal);
    expect(payload.branch).toBe('main');
    expect(payload.stagedFiles).toBe(4);
    expect(payload.truncated).toBe(false);
    expect(payload.diff).toContain('-const x = 1;');
    expect(payload.diff).toContain('+const x = 2;');
    expect(payload.diff).toContain('+export const y = 1;');
    expect(payload.diff).toContain('-obsolete();');
    expect(payload.diff).toContain('diff --git a/oldname.ts b/newname.ts');
    expect(payload.diff).not.toContain('unstaged-only.ts');
    expect(payload.diff).not.toContain('conflict.ts');
    expect(payload.diff).not.toContain('conflict-both-added.ts');
    expect(payload.statSummary).toContain('R oldname.ts -> newname.ts');
    expect(called.every((c) => c.action !== 'blob' || c.params.source !== 'worktree')).toBe(true);
    expect(called.some((c) => c.action === 'blob' && c.params.path === 'deleted.ts' && c.params.source === 'index')).toBe(false);
  });

  test('prioritizes non-binary source files over binaries/lockfiles, bounds statSummary, and handles binary/tooLarge/diff budget', async () => {
    const blobsRead: string[] = [];
    const ctx = {
      call: async (_m: Machine, _proto: unknown, action: string, params: Record<string, unknown>) => {
        if (action === 'status') {
          return {
            branch: 'feat/big',
            ahead: 0,
            behind: 0,
            files: [
              { path: 'assets/logo.png', x: 'M', y: '.', kind: 'changed' },
              { path: 'package-lock.json', x: 'M', y: '.', kind: 'changed' },
              { path: 'src/app.ts', x: 'M', y: '.', kind: 'changed' },
              { path: 'src/huge.ts', x: 'M', y: '.', kind: 'changed' },
            ],
          };
        }
        if (action === 'diffStat') {
          return {
            worktree: null,
            staged: {
              'assets/logo.png': [0, 0],
              'package-lock.json': [500, 100],
              'src/app.ts': [2, 1],
              'src/huge.ts': [10, 5],
            },
          };
        }
        if (action === 'blob') {
          blobsRead.push(String(params.path));
          if (params.path === 'src/app.ts') {
            return {
              exists: true,
              text: params.source === 'head' ? 'const msg = "旧版本";\n' : `const msg = "${'中文'.repeat(200)}";\n`,
              size: 620,
            };
          }
          if (params.path === 'src/huge.ts') {
            return { exists: true, tooLarge: true, text: '', size: 10 << 20 };
          }
          return { exists: true, binary: true, text: '', size: 4096 };
        }
        throw new Error(`unexpected ${action}`);
      },
    } as never;

    const payload = await collectStagedDiff(ctx, {} as Machine, '/repo', new AbortController().signal, {
      maxFiles: 2,
      maxDiffBytes: 400,
    });
    expect(payload.stagedFiles).toBe(4);
    expect(payload.truncated).toBe(true);
    // Source files inspected first; binary asset and lockfile summarized in stat footer.
    expect(blobsRead.every((p) => p === 'src/app.ts' || p === 'src/huge.ts')).toBe(true);
    expect(payload.statSummary).toContain('M src/app.ts (+2 -1)');
    expect(payload.statSummary).toContain('... +2 more files (500 added, 100 deleted)');
    expect(payload.diff).toContain('... [truncated]');
    expect(payload.diff).not.toContain('\uFFFD');
  });

  test('summarizes binary and tooLarge blobs within diff output', async () => {
    const ctx = {
      call: async (_m: Machine, _proto: unknown, action: string, params: Record<string, unknown>) => {
        if (action === 'status') {
          return {
            branch: 'main',
            ahead: 0,
            behind: 0,
            files: [
              { path: 'img.png', x: 'A', y: '.', kind: 'changed' },
              { path: 'big.json', x: 'M', y: '.', kind: 'changed' },
            ],
          };
        }
        if (action === 'diffStat') return { worktree: null, staged: {} };
        if (action === 'blob') {
          if (params.path === 'img.png') return { exists: true, binary: true, text: '', size: 1024 };
          return { exists: true, tooLarge: true, text: '', size: 9 << 20 };
        }
        throw new Error(`unexpected ${action}`);
      },
    } as never;

    const payload = await collectStagedDiff(ctx, {} as Machine, '/repo', new AbortController().signal);
    expect(payload.diff).toContain('Binary file changed (A)');
    expect(payload.diff).toContain('Large file omitted from diff');
    expect(payload.truncated).toBe(true);
  });

  test('fails with nothing_staged when no files are staged or only unmerged exist', async () => {
    const ctx = {
      call: async (_m: Machine, _proto: unknown, action: string) => {
        if (action === 'status') {
          return {
            branch: 'main',
            ahead: 0,
            behind: 0,
            files: [
              { path: 'a.ts', x: '.', y: 'M', kind: 'changed' },
              { path: 'c.ts', x: 'U', y: 'U', kind: 'unmerged' },
            ],
          };
        }
        return { worktree: null, staged: null };
      },
    } as never;
    await expect(collectStagedDiff(ctx, {} as Machine, '/repo', new AbortController().signal)).rejects.toMatchObject({
      code: 'nothing_staged',
      status: 400,
    });
  });
});
