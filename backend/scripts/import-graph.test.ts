import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { affectedFiles, BACKEND_ALIASES, buildRuntimeImportGraph, extractImports } from './import-graph.ts';

describe('extractImports', () => {
  it('extracts static, type-only, side-effect, re-export, dynamic, import-type, and require specifiers', () => {
    const src = [
      "// import { ignored } from './a.ts';",
      "import { a } from '#kernel/a.ts';",
      "import type { Foo } from '../plugins/b/types.ts';",
      "import { type Bar } from '../plugins/b/bar.ts';",
      "import '#shared/side.ts';",
      "export { x } from './x.ts';",
      "export type { T } from '../t.ts';",
      "export * from '#machine/m.ts';",
      "const lazy = () => import('#hosts/h.ts');",
      "type Dyn = import('../plugins/c/c.ts').Row;",
      "const cjs = require('../collab/api');",
      "import type from 'pkg';",
      'obj.import("./nope");',
      'obj.require("./nope2");',
      'const jsx = <><div>hello</div><div>{import(`./lazy`)}</div></>;',
      'const raw = String.raw`\\unicode`; const regex = /import("ignored")/;',
    ].join('\n');

    expect(extractImports(src)).toEqual([
      { specifier: '#kernel/a.ts', line: 2, typeOnly: false, dynamic: false },
      { specifier: '../plugins/b/types.ts', line: 3, typeOnly: true, dynamic: false },
      { specifier: '../plugins/b/bar.ts', line: 4, typeOnly: false, dynamic: false },
      { specifier: '#shared/side.ts', line: 5, typeOnly: false, dynamic: false },
      { specifier: './x.ts', line: 6, typeOnly: false, dynamic: false },
      { specifier: '../t.ts', line: 7, typeOnly: true, dynamic: false },
      { specifier: '#machine/m.ts', line: 8, typeOnly: false, dynamic: false },
      { specifier: '#hosts/h.ts', line: 9, typeOnly: false, dynamic: true },
      { specifier: '../plugins/c/c.ts', line: 10, typeOnly: true, dynamic: true },
      { specifier: '../collab/api', line: 11, typeOnly: false, dynamic: true },
      { specifier: 'pkg', line: 12, typeOnly: false, dynamic: false },
      { specifier: './lazy', line: 15, typeOnly: false, dynamic: true },
    ]);
  });
});

describe('buildRuntimeImportGraph & affectedFiles', () => {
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
      'shared/util.ts': "import data from '../spec/data.json' with { type: 'json' }; export const u = data.value;",
      'kernel/core.ts': "import { u } from '#shared/util.ts';\nexport const c = u;\n",
      'plugins/foo/hub.ts': "import { c } from '@host/core';\nexport const f = c;\n",
      'plugins/foo/hub.test.ts': "import { f } from './hub.ts';\nexport { f };\n",
      'plugins/bar/hub.ts': "import type { T } from '#shared/util.ts'; export const b = 2;\n",
      'plugins/bar/hub.test.ts': "import { b } from './hub.js';\nexport { b };\n",
    });

    const graph = buildRuntimeImportGraph({
      rootDir: root,
      sourceRoots: ['shared', 'kernel', 'plugins'],
      workspace: new Map([['@host/core', 'kernel/core.ts']]),
      aliases: BACKEND_ALIASES,
    });
    expect([...affectedFiles(graph, ['shared/util.ts'])].sort()).toEqual([
      'kernel/core.ts',
      'plugins/foo/hub.test.ts',
      'plugins/foo/hub.ts',
      'shared/util.ts',
    ]);
    expect(affectedFiles(graph, ['spec/data.json'])).toEqual(new Set(['spec/data.json', ...affectedFiles(graph, ['shared/util.ts'])]));
    expect([...affectedFiles(graph, ['plugins/bar/hub.ts'])].sort()).toEqual(['plugins/bar/hub.test.ts', 'plugins/bar/hub.ts']);
  });
});
