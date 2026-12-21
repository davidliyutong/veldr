import { extended } from '../shared/testdata/extended.ts';
import { describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import {
  addedExceptions,
  auditAllAllowlists,
  formatAllowlistSummary,
  loadAllowlist,
  reconcileAllowlist,
  validateAllowlistObject,
} from './allowlists.ts';
import { createTestRepo, makeTestRepo } from './test-repo.ts';

describe('validateAllowlistObject', () => {
  it('accepts a valid sorted allowlist', () => {
    const res = validateAllowlistObject(
      {
        schema: 1,
        name: 'demo-list',
        description: 'Demo allowlist',
        owner: 'backend/scripts/demo.ts',
        entries: [{ key: 'a -> b', reason: 'legacy' }, { key: 'c -> d' }],
      },
      'demo-list',
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.data.entries.map((e) => e.key)).toEqual(['a -> b', 'c -> d']);
  });

  it('rejects unsorted, duplicate, wrong-schema, or mismatched-name allowlists', () => {
    const res = validateAllowlistObject(
      {
        schema: 2,
        name: 'wrong-name',
        description: '',
        owner: '',
        extra: true,
        entries: [{ key: 'b' }, { key: 'a' }, { key: 'a', reason: '' }],
      },
      'expected-name',
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors.some((e) => e.includes('schema must be 1'))).toBe(true);
      expect(res.errors.some((e) => e.includes('does not match filename'))).toBe(true);
      expect(res.errors.some((e) => e.includes('not sorted'))).toBe(true);
      expect(res.errors.some((e) => e.includes('duplicate'))).toBe(true);
      expect(res.errors.some((e) => e.includes('unknown top-level'))).toBe(true);
    }
  });
});

describe('reconcileAllowlist', () => {
  it('separates unexpected violations, stale entries, and matched entries', () => {
    const r = reconcileAllowlist(['a', 'b', 'c'], ['b', 'c', 'd']);
    expect(r).toEqual({
      unexpected: ['d'],
      stale: ['a'],
      matched: ['b', 'c'],
    });
  });
});

describe('loadAllowlist & auditAllAllowlists', () => {
  it('loads valid files, checks owner existence, and formats entry-count summary', () => {
    const root = makeTestRepo('veldr-allowlists-', {
      'backend/scripts/checkA.ts': '// owner\n',
      'spec/allowlists/alpha.json': JSON.stringify({
        schema: 1,
        name: 'alpha',
        description: 'Alpha list',
        owner: 'backend/scripts/checkA.ts',
        entries: [{ key: 'x', reason: 'legacy' }],
      }),
      'spec/allowlists/beta.json': JSON.stringify({
        schema: 1,
        name: 'beta',
        description: 'Beta list',
        owner: 'backend/scripts/missing.ts',
        entries: [],
      }),
    });

    const alpha = loadAllowlist(root, 'alpha');
    expect([...alpha.keys]).toEqual(['x']);
    expect(alpha.reasons.get('x')).toBe('legacy');

    const rows = auditAllAllowlists(root);
    expect(rows.map((r) => ({ name: r.name, count: r.count, ok: r.errors.length === 0 }))).toEqual([
      { name: 'alpha', count: 1, ok: true },
      { name: 'beta', count: 0, ok: false },
    ]);
    const summary = formatAllowlistSummary(rows);
    expect(summary).toContain('alpha');
    expect(summary).toContain('TOTAL');
    expect(summary).toContain('1');
  });
});

extended('compares historical allowlists by name and key, refusing a missing base', () => {
  const repo = createTestRepo({ 'owner.ts': '' }, { prefix: 'allowlists-', dirs: ['spec/allowlists'] });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo.root, stdio: 'pipe' });
  git('init', '-q');
  const save = (name: string, key: string) =>
    repo.write(
      `spec/allowlists/${name}.json`,
      JSON.stringify({ schema: 1, name, owner: 'owner.ts', description: 'test', entries: [{ key }] }),
    );
  save('alpha', 'old');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base');
  expect(addedExceptions(repo.root, 'HEAD')).toEqual([]);
  save('alpha', 'new');
  save('beta', 'old');
  expect(addedExceptions(repo.root, 'HEAD')).toEqual(['spec/allowlists/alpha.json: new', 'spec/allowlists/beta.json: old']);
  expect(() => addedExceptions(repo.root, 'missing-base')).toThrow();
});
