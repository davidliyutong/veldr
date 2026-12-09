import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { checkCoreImports, checkPluginBoundaries, extractImports } from './plugin-boundaries.ts';

const REPO_ROOT = resolve(dirname(import.meta.path), '../..');

describe('extractImports', () => {
  it('captures static, type, side-effect, re-export, dynamic, import-type, and require imports with exact line numbers', () => {
    const src = [
      "// import { ignored } from '../git/state';",
      '/* multi-line',
      "   import { alsoIgnored } from '../files/ops';",
      '*/',
      "import { a } from '../platform';",
      'import type {',
      '  Foo,',
      "} from '../git/aiHooks';",
      "import '../git/follow';",
      "export { x } from '../files/api';",
      "export * from '../chat/imports';",
      "const lazy = () => import('../databases/api');",
      "type Dyn = import('../search/model').Row;",
      "const cjs = require('../collab/api');",
      'const literal = "import { nope } from \'../git/ops\'";',
      'const tmpl = `import { nope2 } from "../files/ops" ${import("../vault/api")}`;',
      'const re = /foo\\/bar/g;',
      'obj.import("../ignored/method");',
    ].join('\n');

    expect(extractImports(src)).toEqual([
      { specifier: '../platform', line: 5 },
      { specifier: '../git/aiHooks', line: 8 },
      { specifier: '../git/follow', line: 9 },
      { specifier: '../files/api', line: 10 },
      { specifier: '../chat/imports', line: 11 },
      { specifier: '../databases/api', line: 12 },
      { specifier: '../search/model', line: 13 },
      { specifier: '../collab/api', line: 14 },
      { specifier: '../vault/api', line: 16 },
    ]);
  });
});

describe('checkPluginBoundaries', () => {
  const dirs: string[] = [];

  const makeRepo = (files: Record<string, string>): string => {
    const root = mkdtempSync(join(tmpdir(), 'veldr-plugin-boundaries-'));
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

  it('allows intra-plugin, platform, approved host files, parent app, and external imports', () => {
    const root = makeRepo({
      'web/src/plugins/platform/contracts.ts': "import type { MenuEntry } from '../../contextMenu';\nexport const X = 1;\n",
      'web/src/plugins/git/state.ts': 'export const s = 1;\n',
      'web/src/plugins/git/panel.tsx': [
        "import { useState } from 'react';",
        "import { t } from '../../i18n';",
        "import type { PluginDef } from '../api';",
        "import { isPluginOn } from '../registry';",
        "import { lazyPlugin } from '../lazy';",
        "import { createDiffEditor } from '../monaco';",
        "import { registerMonacoEditorHook } from '../monacoHooks';",
        "import { addEditorMenuItems } from '../monacoMenu';",
        "import { saveHandlers } from '../saveKey';",
        "import { serviceRegistry } from '../platform';",
        "import { FileExplorerService } from '../platform/contracts';",
        "import { s } from './state';",
        'export const Panel = () => ({ useState, t, isPluginOn, lazyPlugin, createDiffEditor, registerMonacoEditorHook, addEditorMenuItems, saveHandlers, serviceRegistry, FileExplorerService, s });',
      ].join('\n'),
      'web/src/plugins/files/ops.ts': 'export const f = 1;\n',
    });

    const report = checkPluginBoundaries(root);
    expect(report.violations).toEqual([]);
    expect(report.plugins).toEqual(['files', 'git']);
    expect(report.files).toBe(4);
  });

  it('rejects direct cross-plugin imports (static, nested subdir, dynamic, re-export, and plugins/index)', () => {
    const root = makeRepo({
      'web/src/plugins/platform/contracts.ts': "import { bad } from '../git/state';\nexport { bad };\n",
      'web/src/plugins/git/state.ts': 'export const bad = 1;\n',
      'web/src/plugins/git/sub/deep.ts': "import { ops } from '../../files/ops';\nexport { ops };\n",
      'web/src/plugins/files/ops.ts': [
        "import type { Status } from '../git/api';",
        "export { x } from '../databases/api';",
        "const dyn = () => import('../chat/imports');",
        "import '../index';",
        'export type T = Status;',
        'export { dyn };',
      ].join('\n'),
      'web/src/plugins/databases/api.ts': 'export const x = 1;\n',
      'web/src/plugins/chat/imports.ts': 'export const y = 1;\n',
    });

    const report = checkPluginBoundaries(root);
    expect(report.violations.map((v) => `${v.file}:${v.line} -> ${v.specifier}`)).toEqual([
      'web/src/plugins/platform/contracts.ts:1 -> ../git/state',
      'web/src/plugins/files/ops.ts:1 -> ../git/api',
      'web/src/plugins/files/ops.ts:2 -> ../databases/api',
      'web/src/plugins/files/ops.ts:3 -> ../chat/imports',
      'web/src/plugins/files/ops.ts:4 -> ../index',
      'web/src/plugins/git/sub/deep.ts:1 -> ../../files/ops',
    ]);
  });

  it('passes with zero violations on the live repository', () => {
    const report = checkPluginBoundaries(REPO_ROOT);
    expect(report.violations).toEqual([]);
    expect(report.plugins.length).toBeGreaterThanOrEqual(15);
    expect(report.files).toBeGreaterThan(100);
  });
});

describe('checkCoreImports', () => {
  const dirs: string[] = [];
  const makeRepo = (files: Record<string, string>): string => {
    const root = mkdtempSync(join(tmpdir(), 'veldr-core-imports-'));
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

  const repo = () =>
    makeRepo({
      'web/src/plugins/registry.ts': 'export const r = 1;\n',
      'web/src/plugins/platform/contracts.ts': 'export const c = 1;\n',
      'web/src/plugins/git/i18n/en.ts': 'export const en = {};\n',
      'web/src/plugins/git/state.ts': 'export const s = 1;\n',
      'web/src/plugins/chat/protocol.ts': 'export const p = 1;\n',
      // The plugin host, platform/ and the catalogs' i18n are the core's way in.
      'web/src/App.tsx': "import { r } from './plugins/registry';\nimport { c } from './plugins/platform/contracts';\n",
      'web/src/i18n/en.ts': "import { en as gitEn } from '../plugins/git/i18n/en';\n",
      // Tests may reach into a plugin.
      'web/src/__tests__/git.test.ts': "import { s } from '../plugins/git/state';\n",
      // A plugin's own module, from the core and from the Mobile PWA.
      'web/src/components/Panel.tsx': "import { s } from '../plugins/git/state';\n",
      'web/src/lib/other.ts': "import { en } from '../plugins/git/i18n/en';\n",
      'mobile/src/chat/source.ts': "import { p } from '../../../web/src/plugins/chat/protocol.ts';\n",
    });

  it("allows the plugin host, platform/ and the catalogs, and refuses a plugin's own modules", () => {
    const report = checkCoreImports(repo(), new Set());
    expect(report.violations.map((v) => `${v.file}:${v.line} -> ${v.specifier}`)).toEqual([
      'web/src/components/Panel.tsx:1 -> ../plugins/git/state',
      'web/src/lib/other.ts:1 -> ../plugins/git/i18n/en',
      'mobile/src/chat/source.ts:1 -> ../../../web/src/plugins/chat/protocol.ts',
    ]);
    expect(report.stale).toEqual([]);
  });

  it('passes known imports over and names those that no longer occur', () => {
    const known = new Set(['web/src/components/Panel.tsx -> git/state', 'web/src/App.tsx -> files/view']);
    const report = checkCoreImports(repo(), known);
    expect(report.violations.map((v) => v.file)).toEqual(['web/src/lib/other.ts', 'mobile/src/chat/source.ts']);
    expect(report.stale).toEqual(['web/src/App.tsx -> files/view']);
  });

  it('passes on the live repository, every known import still there', () => {
    const report = checkCoreImports(REPO_ROOT);
    expect(report.violations).toEqual([]);
    expect(report.stale).toEqual([]);
  });
});
