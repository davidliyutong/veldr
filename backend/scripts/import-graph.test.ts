import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { affectedFiles, BACKEND_ALIASES, buildBackendImportGraph, buildImportGraph, extractImports, tokenize } from './import-graph.ts';

const BACKEND_ROOT = resolve(dirname(import.meta.path), '..');

describe('tokenize', () => {
  it('strips comments, handles regex vs JSX closing tags, numbers, strings and templates', () => {
    const src = [
      '// comment with setTimeout(fn, 100)',
      '/* block',
      '   Bun.sleep(50) */',
      'const el = <div>hello</div><div>world</div>;',
      'const re = /foo\\/bar/gi;',
      'const n = 0;',
      'const s = "a\\"b";',
      'const t = `head ${foo(1)} tail`;',
    ].join('\n');
    const toks = tokenize(src);
    expect(toks.some((t) => t.value === 'setTimeout' || t.value === 'Bun')).toBe(false);
    // JSX closing tags must NOT swallow `<div>world</div>` as a regex literal.
    expect(toks.filter((t) => t.kind === 'ident' && t.value === 'world')).toHaveLength(1);
    expect(toks.find((t) => t.kind === 'number' && t.value === '0')).toEqual({ kind: 'number', value: '0', line: 6 });
    expect(toks.find((t) => t.kind === 'string')?.value).toBe('a"b');
    expect(toks.filter((t) => t.kind === 'template').map((t) => t.value)).toEqual(['head ', ' tail']);
    expect(toks.find((t) => t.kind === 'ident' && t.value === 'foo')).toEqual({ kind: 'ident', value: 'foo', line: 8 });
  });
});

describe('extractImports', () => {
  it('extracts static, type-only, side-effect, re-export, dynamic, import-type, and require specifiers', () => {
    const src = [
      "// import { ignored } from './a.ts';",
      "import { a } from '#kernel/a.ts';",
      "import type { Foo } from '#features/b/types.ts';",
      "import { type Bar } from '#features/b/bar.ts';",
      "import '#shared/side.ts';",
      "export { x } from './x.ts';",
      "export type { T } from '../t.ts';",
      "export * from '#machine/m.ts';",
      "const lazy = () => import('#hosts/h.ts');",
      "type Dyn = import('#features/c/c.ts').Row;",
      "const cjs = require('../collab/api');",
      "import type from 'pkg';",
      'obj.import("./nope");',
      'obj.require("./nope2");',
    ].join('\n');

    expect(extractImports(src)).toEqual([
      { specifier: '#kernel/a.ts', line: 2, typeOnly: false, dynamic: false },
      { specifier: '#features/b/types.ts', line: 3, typeOnly: true, dynamic: false },
      { specifier: '#features/b/bar.ts', line: 4, typeOnly: false, dynamic: false },
      { specifier: '#shared/side.ts', line: 5, typeOnly: false, dynamic: false },
      { specifier: './x.ts', line: 6, typeOnly: false, dynamic: false },
      { specifier: '../t.ts', line: 7, typeOnly: true, dynamic: false },
      { specifier: '#machine/m.ts', line: 8, typeOnly: false, dynamic: false },
      { specifier: '#hosts/h.ts', line: 9, typeOnly: false, dynamic: true },
      { specifier: '#features/c/c.ts', line: 10, typeOnly: true, dynamic: true },
      { specifier: '../collab/api', line: 11, typeOnly: false, dynamic: true },
      { specifier: 'pkg', line: 12, typeOnly: false, dynamic: false },
    ]);
  });
});

describe('buildImportGraph & affectedFiles', () => {
  const dirs: string[] = [];
  const makeDir = (files: Record<string, string>): string => {
    const root = mkdtempSync(join(tmpdir(), 'veldr-import-graph-'));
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

  it('computes transitive reverse importers across relative and aliased imports', () => {
    const root = makeDir({
      'shared/util.ts': 'export const u = 1;\n',
      'kernel/core.ts': "import { u } from '#shared/util.ts';\nexport const c = u;\n",
      'features/foo/hub.ts': "import { c } from '#kernel/core';\nexport const f = c;\n",
      'features/foo/hub.test.ts': "import { f } from './hub.ts';\nexport { f };\n",
      'features/bar/hub.ts': 'export const b = 2;\n',
      'features/bar/hub.test.ts': "import { b } from './hub.js';\nexport { b };\n",
    });

    const graph = buildImportGraph({ rootDir: root, aliases: BACKEND_ALIASES });
    expect([...affectedFiles(graph, ['shared/util.ts'])].sort()).toEqual([
      'features/foo/hub.test.ts',
      'features/foo/hub.ts',
      'kernel/core.ts',
      'shared/util.ts',
    ]);
    expect([...affectedFiles(graph, ['features/bar/hub.ts'])].sort()).toEqual(['features/bar/hub.test.ts', 'features/bar/hub.ts']);
  });

  it('builds cleanly over the live backend/', () => {
    const graph = buildBackendImportGraph(BACKEND_ROOT);
    expect(graph.files.length).toBeGreaterThan(500);
    const affected = affectedFiles(graph, ['shared/lib/brand.ts']);
    expect(affected.size).toBeGreaterThan(10);
  });
});
