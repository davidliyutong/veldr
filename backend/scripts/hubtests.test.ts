// The hub-side tests run on Windows too (CI's desktop job, `make test-win`),
// where files have no POSIX permission bits: Node and Bun report 0o666 (or
// 0o444) whatever was asked. An assertion on a file's mode there says so
// in an enclosing guard, or its test or suite skips on
// Windows (`skipIf(process.platform === 'win32')`), else the Windows job
// fails on it.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import traverse from '@babel/traverse';
import { parseSource } from './import-graph.ts';
import { backendTestFiles, hubTestFiles } from './hubtests.ts';

const ROOT = join(import.meta.dir, '..');
const REPO = join(ROOT, '..');

/** The lines of text asserting a POSIX mode without a Windows guard. */
export function unguardedModeAsserts(text: string): number[] {
  if (!/\.mode\s*&/.test(text)) return [];
  const out: number[] = [];
  traverse(parseSource(text), {
    BinaryExpression(path) {
      const { left, operator, right, loc } = path.node;
      if (
        operator !== '&' ||
        !loc ||
        !/\.mode$/.test(text.slice(left.start!, left.end!)) ||
        !/^0o[0-7]+$/.test(text.slice(right.start!, right.end!))
      )
        return;
      if (!path.findParent((p) => p.isCallExpression() && p.get('callee').isIdentifier({ name: 'expect' }))) return;
      const guarded = path.find((p) => {
        const parent = p.parentPath;
        if (parent?.isIfStatement() && p.key === 'consequent') {
          const cond = parent.node.test;
          return /^process\.platform\s*!==\s*['"]win32['"]$/.test(text.slice(cond.start!, cond.end!));
        }
        if (!p.isCallExpression()) return false;
        const fn = p.node.callee;
        return /^(test|it|describe|extended|extendedDescribe)\.skipIf\(process\.platform\s*===\s*['"]win32['"]\)$/.test(
          text.slice(fn.start!, fn.end!),
        );
      });
      if (!guarded) out.push(loc.start.line);
    },
  });
  return out;
}

describe('the hub-side tests', () => {
  test('the files test:hub runs', () => {
    const files = hubTestFiles(ROOT);
    expect(files).toContain('shared/host/bundle.test.ts');
    expect(files).toContain('shared/store/host.test.ts');
    expect(files).toContain('hosts/bun/serve.test.ts');
    expect(files).toContain('kernel/config/settings/settings.test.ts');
    expect(files).toContain('kernel/machines/machine.test.ts');
    expect(files).toContain('../plugins/vault/hub/__tests__/store.test.ts');
    expect(files).toContain('../plugins/pricing/shared/__tests__/pricing.test.ts');
    expect(files.some((f) => /^(?:hosts\/)?machine\//.test(f))).toBe(false);
    expect(files.some((f) => f.startsWith('../plugins/') && !/\/(?:hub|shared)\/__tests__\//.test(f))).toBe(false);
  });

  test('assert POSIX modes only off Windows', () => {
    const found: string[] = [];
    for (const f of hubTestFiles(ROOT)) {
      for (const n of unguardedModeAsserts(readFileSync(join(ROOT, f), 'utf8'))) found.push(`${f}:${n}`);
    }
    expect(found).toEqual([]);
  });

  test('a guard on the line or a test that skips on Windows counts', () => {
    expect(unguardedModeAsserts(`test('x', () => {\n  expect(statSync(p).mode & 0o777).toBe(0o600);\n});`)).toEqual([2]);
    expect(unguardedModeAsserts(`  if (process.platform !== 'win32') expect(st.mode & 0o777).toBe(0o600);`)).toEqual([]);
    expect(
      unguardedModeAsserts(`test.skipIf(process.platform === 'win32')('y', () => {\n  expect(st.mode & 0o777).toBe(0o600);\n});`),
    ).toEqual([]);
  });

  test('a skipped suite covers its nested tests only', () => {
    const assertion = 'expect(st.mode & 0o777).toBe(0o600);';
    expect(
      unguardedModeAsserts(`describe.skipIf(process.platform === 'win32')('unix', () => {
      test('nested', () => { ${assertion} });
    });
    if (process.platform !== 'win32') { ${assertion} } else { ${assertion} }`),
    ).toEqual([4]);
  });

  test('every non-UI, non-desktop plugin test file is discovered by backendTestFiles', () => {
    const discovered = new Set(backendTestFiles(ROOT).map((f) => f.replace(/^\.\.\//, '')));
    const missing = [...new Bun.Glob('plugins/*/**/*.test.{ts,tsx}').scanSync({ cwd: REPO })]
      .map((p) => p.replaceAll('\\', '/'))
      .filter((p) => !/\/(?:ui|desktop|node_modules|dist)\//.test(p))
      .filter((p) => !discovered.has(p))
      .sort();
    expect(missing).toEqual([]);
  });
});
