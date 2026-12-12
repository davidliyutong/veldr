import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { auditAllAllowlists, formatAllowlistSummary, loadAllowlist, reconcileAllowlist, validateAllowlistObject } from './allowlists.ts';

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
  const dirs: string[] = [];
  const makeRepo = (files: Record<string, string>): string => {
    const root = mkdtempSync(join(tmpdir(), 'veldr-allowlists-'));
    dirs.push(root);
    for (const [rel, content] of Object.entries(files)) {
      const abs = join(root, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content, 'utf8');
    }
    return root;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('loads valid files, checks owner existence, and formats entry-count summary', () => {
    const root = makeRepo({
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
