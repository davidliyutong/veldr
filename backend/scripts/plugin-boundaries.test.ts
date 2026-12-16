import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  checkCoreImports,
  checkCorePluginIds,
  checkPluginBoundaries,
  checkPluginCssBoundaries,
  checkPluginI18nBoundaries,
  extractImports,
} from './plugin-boundaries.ts';

const REPO_ROOT = resolve(dirname(import.meta.path), '../..');

describe('extractImports', () => {
  it('captures static, type, side-effect, re-export, dynamic, import-type, and require imports with exact line numbers', () => {
    const src = [
      "// import { ignored } from '../git/state';",
      '/* multi-line',
      "   import { alsoIgnored } from '../files/ops';",
      '*/',
      "import { a } from '@host/services';",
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
      { specifier: '@host/services', line: 5 },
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

  it('allows intra-plugin, platform, public host entries, and external imports', () => {
    const root = makeRepo({
      'renderer/src/plugin-host/internal/tool.ts': 'export const internal = true;',
      'renderer/src/plugin-host/platform/contracts.ts':
        "import type { MenuEntry } from '@workspace/ui/contextMenu';\nexport const X = 1;\n",
      'plugins/git/ui/state.ts': 'export const s = 1;\n',
      'plugins/git/ui/panel.tsx': [
        "import { useState } from 'react';",
        "import { t } from '@host/i18n';",
        "import type { PluginDef } from '@host/contributions';",
        "import { isPluginOn } from '@host/registry';",
        "import { manifestBase } from '@host/manifest';",
        "import { createDiffEditor } from '@host/editor';",
        "import { registerMonacoEditorHook } from '@host/editorHooks';",
        "import { addEditorMenuItems } from '@host/editorMenu';",
        "import { saveHandlers } from '@host/saveKey';",
        "import { serviceRegistry } from '@host/services';",
        "import { FileExplorerService } from '@host/services';",
        "import { s } from './state';",
        "import '../shared/contract.ts';",
        'export const Panel = () => ({ useState, t, isPluginOn, manifestBase, createDiffEditor, registerMonacoEditorHook, addEditorMenuItems, saveHandlers, serviceRegistry, FileExplorerService, s });',
      ].join('\n'),
      'plugins/files/ui/ops.ts': 'export const f = 1;\n',
    });

    const report = checkPluginBoundaries(root);
    expect(report.violations).toEqual([]);
    expect(report.plugins).toEqual(['files', 'git']);
    expect(report.files).toBe(4);
  });

  it('rejects direct cross-plugin imports (static, nested subdir, dynamic, re-export, and app composition)', () => {
    const root = makeRepo({
      'renderer/src/plugin-host/platform/contracts.ts': "import { bad } from '../../../../plugins/git/ui/state';\nexport { bad };\n",
      'plugins/git/ui/state.ts': 'export const bad = 1;\n',
      'plugins/git/ui/sub/deep.ts': "import { ops } from '../../../files/ui/ops';\nexport { ops };\n",
      'plugins/files/ui/ops.ts': [
        "import type { Status } from '../../git/ui/api';",
        "export { x } from '../../databases/ui/api';",
        "const dyn = () => import('../../chat/ui/imports');",
        "import '../../../renderer/src/app/plugins';",
        'export type T = Status;',
        'export { dyn };',
      ].join('\n'),
      'plugins/databases/ui/api.ts': 'export const x = 1;\n',
      'plugins/chat/ui/imports.ts': 'export const y = 1;\n',
    });

    const report = checkPluginBoundaries(root);
    expect(report.violations.map((v) => `${v.file}:${v.line} -> ${v.specifier}`)).toEqual([
      'renderer/src/plugin-host/platform/contracts.ts:1 -> ../../../../plugins/git/ui/state',
      'plugins/files/ui/ops.ts:1 -> ../../git/ui/api',
      'plugins/files/ui/ops.ts:2 -> ../../databases/ui/api',
      'plugins/files/ui/ops.ts:3 -> ../../chat/ui/imports',
      'plugins/files/ui/ops.ts:4 -> ../../../renderer/src/app/plugins',
      'plugins/git/ui/sub/deep.ts:1 -> ../../../files/ui/ops',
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
      'renderer/src/plugin-host/registry.ts': 'export const r = 1;\n',
      'renderer/src/plugin-host/platform/contracts.ts': 'export const c = 1;\n',
      'plugins/git/ui/i18n/en.ts': 'export const en = {};\n',
      'plugins/git/ui/state.ts': 'export const s = 1;\n',
      'plugins/chat/ui/protocol.ts': 'export const p = 1;\n',
      // The plugin host, platform/ and the catalogs' i18n are the core's way in.
      'renderer/src/App.tsx': "import { r } from './plugin-host/registry';\nimport { c } from './plugin-host/platform/contracts';\n",
      'renderer/src/i18n/builtins.en.ts': "import { en as gitEn } from '../../../plugins/git/ui/i18n/en';\n",
      // Tests may reach into a plugin.
      'renderer/src/__tests__/git.test.ts': "import { s } from '../../../plugins/git/ui/state';\n",
      // A plugin's own module, from the core and from the Mobile PWA.
      'renderer/src/components/Panel.tsx': "import { s } from '../../../plugins/git/ui/state';\n",
      'renderer/src/plugin-host/helper.ts': "import '../../../plugins/git/ui/state';",
      'renderer/src/lib/other.ts': "import { en } from '../../../plugins/git/ui/i18n/en';\n",
      'mobile/src/chat/source.ts': "import { p } from '../../../plugins/chat/ui/protocol.ts';\n",
    });

  it("allows the plugin host, platform/ and the catalogs, and refuses a plugin's own modules", () => {
    const report = checkCoreImports(repo(), new Set());
    expect(report.violations.map((v) => `${v.file}:${v.line} -> ${v.specifier}`)).toEqual([
      'renderer/src/components/Panel.tsx:1 -> ../../../plugins/git/ui/state',
      'renderer/src/lib/other.ts:1 -> ../../../plugins/git/ui/i18n/en',
      'renderer/src/plugin-host/helper.ts:1 -> ../../../plugins/git/ui/state',
      'mobile/src/chat/source.ts:1 -> ../../../plugins/chat/ui/protocol.ts',
    ]);
    expect(report.stale).toEqual([]);
  });

  it('passes known imports over and names those that no longer occur', () => {
    const known = new Set(['renderer/src/components/Panel.tsx -> git/ui/state', 'renderer/src/App.tsx -> files/view']);
    const report = checkCoreImports(repo(), known);
    expect(report.violations.map((v) => v.file)).toEqual([
      'renderer/src/lib/other.ts',
      'renderer/src/plugin-host/helper.ts',
      'mobile/src/chat/source.ts',
    ]);
    expect(report.stale).toEqual(['renderer/src/App.tsx -> files/view']);
  });

  it('forbids mobile/src from importing anything under renderer/src/plugin-host/** including platform/ and host modules', () => {
    const root = makeRepo({
      'renderer/src/plugin-host/index.ts': 'export const idx = 1;\n',
      'renderer/src/plugin-host/registry.ts': 'export const r = 1;\n',
      'renderer/src/plugin-host/platform/index.ts': 'export const p = 1;\n',
      'renderer/src/plugin-host/platform/contracts.ts': 'export const c = 1;\n',
      'plugins/chat/ui/protocol.ts': 'export const cp = 1;\n',
      'mobile/src/a.ts': [
        "import { idx } from '../../renderer/src/plugin-host';",
        "import { r } from '../../renderer/src/plugin-host/registry.ts';",
        "import { p } from '../../renderer/src/plugin-host/platform/index.ts';",
        "import { c } from '../../renderer/src/plugin-host/platform/contracts.ts';",
        "import { cp } from '../../plugins/chat/ui/protocol.ts';",
        'export const all = [idx, r, p, c, cp];',
      ].join('\n'),
    });

    const report = checkCoreImports(root, new Set());
    expect(report.violations.map((v) => `${v.file}:${v.line} -> ${v.target}`)).toEqual([
      'mobile/src/a.ts:1 -> index',
      'mobile/src/a.ts:2 -> registry.ts',
      'mobile/src/a.ts:3 -> platform/index.ts',
      'mobile/src/a.ts:4 -> platform/contracts.ts',
      'mobile/src/a.ts:5 -> chat/ui/protocol.ts',
    ]);
  });

  it('passes on the live repository, every known import still there', () => {
    const report = checkCoreImports(REPO_ROOT);
    expect(report.violations).toEqual([]);
    expect(report.stale).toEqual([]);
  });
});

describe('string-level plugin boundaries (P3 #9)', () => {
  const dirs: string[] = [];
  const makeRepo = (files: Record<string, string>): string => {
    const root = mkdtempSync(join(tmpdir(), 'veldr-plugin-strings-'));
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

  it('enforces plugin i18n key prefix ownership and exempts only the owner and catalogs', () => {
    const root = makeRepo({
      'renderer/src/i18n/index.ts': 'export const t = (k: string) => k;\n',
      'renderer/src/i18n/en.ts': "export const en = { 'pdf.nextPage': 'Next' };\n",
      'plugins/pdf/ui/i18n/en.ts': "export const en = { 'pdf.nextPage': 'Next', 'pdf.failed': 'Failed' } as const;\n",
      'plugins/pdf/ui/PdfView.tsx': "import { t } from '@host/i18n';\nexport const x = t('pdf.nextPage');\n",
      'plugins/pdf/ui/__tests__/pdfView.test.tsx': "import { t } from '@host/i18n';\nexport const x = t('pdf.failed');\n",
      'plugins/git/ui/DiffPane.tsx': "import { t } from '@host/i18n';\nexport const bad = t('pdf.failed');\n",
      'renderer/src/components/Curtain.tsx': "import { t } from '../i18n';\nexport const leak = t('pdf.nextPage');\n",
      // Non-i18n file (no renderer/src/i18n import) should not false-positive on coincidental strings.
      'renderer/src/host/contract/ipc.ts': "export const OP = 'pdf.nextPage';\n",
    });

    const report = checkPluginI18nBoundaries(root, new Set());
    expect(report.violations.map((v) => `${v.file}:${v.line} -> ${v.value}`)).toEqual([
      'renderer/src/components/Curtain.tsx:2 -> pdf.nextPage',
      'plugins/git/ui/DiffPane.tsx:2 -> pdf.failed',
    ]);
    expect(report.stale).toEqual([]);

    const withKnown = checkPluginI18nBoundaries(
      root,
      new Set(['renderer/src/components/Curtain.tsx -> pdf.nextPage', 'renderer/src/stale.ts -> pdf.old']),
    );
    expect(withKnown.violations.map((v) => v.key)).toEqual(['plugins/git/ui/DiffPane.tsx -> pdf.failed']);
    expect(withKnown.stale).toEqual(['renderer/src/stale.ts -> pdf.old']);
  });

  it('enforces plugin CSS class prefix ownership across selectors, classList, and className without dotfile false positives', () => {
    const root = makeRepo({
      'renderer/src/styles/base.css': '.ai-logo { display: inline; }\n',
      'plugins/pdf/ui/pdf.css': '.pdf-view { inset: 0; }\n.pdf-next { visibility: hidden; }\n',
      'plugins/git/ui/git.css': '.git-row { display: flex; }\n',
      'plugins/pdf/ui/PdfView.tsx': 'export const ok = \'<div className="pdf-next">\';\n',
      'plugins/pdf/ui/__tests__/pdfView.test.tsx': "export const okTest = document.querySelector('.pdf-next');\n",
      'renderer/src/selectionScope.ts': "export const HIDDEN = '[hidden], .pdf-next';\n",
      'renderer/src/components/CoreLeak.tsx': [
        'export function Bad(el: HTMLElement) {',
        "  el.classList.contains('pdf-view');",
        "  el.closest('.pdf-future');",
        '  return <div className="git-row ai-logo" />;',
        '}',
      ].join('\n'),
      'renderer/src/fileIcons.tsx': "export const DOTFILE = '.git-blame-ignore-revs';\n",
    });

    const report = checkPluginCssBoundaries(root, new Set());
    expect(report.violations.map((v) => `${v.file}:${v.line} -> ${v.value}`)).toEqual([
      'renderer/src/components/CoreLeak.tsx:2 -> pdf-view',
      'renderer/src/components/CoreLeak.tsx:3 -> pdf-future',
      'renderer/src/components/CoreLeak.tsx:4 -> git-row',
      'renderer/src/selectionScope.ts:1 -> pdf-next',
    ]);
  });

  it('flags core plugin-ID string literals while exempting plugin dirs and tests', () => {
    const root = makeRepo({
      'plugins/chat/ui/index.ts': "export const id = 'chat';\n",
      'plugins/pdf/ui/index.ts': "export const id = 'pdf';\n",
      'plugins/chat/ui/ChatPane.tsx': "export const ok = usePluginOn('chat');\n",
      'renderer/src/components/Workspace.tsx': [
        "export const a = view.plugin === 'chat';",
        "export const b = usePluginOn('pdf');",
        "export const c = 'plugins.chat.enabled';",
        "export const d = { plugin: 'pdf' };",
      ].join('\n'),
      'renderer/src/__tests__/workspace.test.tsx': "export const ok = view.plugin === 'chat';\n",
    });

    const report = checkCorePluginIds(root, new Set());
    expect(report.violations.map((v) => `${v.file}:${v.line} -> ${v.plugin}`)).toEqual([
      'renderer/src/components/Workspace.tsx:1 -> chat',
      'renderer/src/components/Workspace.tsx:2 -> pdf',
      'renderer/src/components/Workspace.tsx:3 -> chat',
      'renderer/src/components/Workspace.tsx:4 -> pdf',
    ]);
  });

  it('enforces PLUGIN_EXTRA_I18N_PREFIXES (vscode code.*) outside the owning plugin', () => {
    const root = makeRepo({
      'plugins/vscode/ui/i18n/en.ts': "export const en = { 'code.title': 'VS Code', 'code.reload': 'Reload' } as const;\n",
      'plugins/vscode/ui/CodeLayer.tsx': "import { t } from '@host/i18n';\nexport const ok = t('code.title');\n",
      'renderer/src/components/Workspace.tsx': "import { t } from '../i18n';\nexport const leak = t('code.title');\n",
    });

    const report = checkPluginI18nBoundaries(root, new Set());
    expect(report.violations.map((v) => `${v.file}:${v.line} -> ${v.value}`)).toEqual([
      'renderer/src/components/Workspace.tsx:2 -> code.title',
    ]);
  });

  it('flags plugin-owned CSS selectors leaked into core styles/ while allowing THEME_OVERRIDE_SHEETS', () => {
    const root = makeRepo({
      'plugins/vscode/ui/vscode.css': '.code-layer { display: block; }\n',
      'renderer/src/styles/panes.css': '.preview { display: flex; }\n.code-slot { position: relative; }\n',
      'renderer/src/styles/material.css': '.code-slot { background: red; }\n',
    });

    const report = checkPluginCssBoundaries(root, new Set());
    expect(report.violations.map((v) => `${v.file}:${v.line} -> ${v.value}`)).toEqual(['renderer/src/styles/panes.css:2 -> code-slot']);
  });

  it('flags .id === plugin and switch(page|plugin|id) cases without flagging target.kind switches', () => {
    const root = makeRepo({
      'plugins/vscode/ui/index.ts': "export const id = 'vscode';\n",
      'plugins/chat/ui/index.ts': "export const id = 'chat';\n",
      'renderer/src/components/Settings.tsx': [
        "export const a = p.id === 'vscode';",
        "export const b = 'vscode' !== p.id;",
        "export function f(page: string) { switch (page) { case 'vscode': return 'codeServer'; default: return page; } }",
        "export function g(target: { kind: string }) { switch (target.kind) { case 'chat': return 1; default: return 0; } }",
      ].join('\n'),
    });

    const report = checkCorePluginIds(root, new Set());
    expect(report.violations.map((v) => `${v.file}:${v.line} -> ${v.plugin}`)).toEqual([
      'renderer/src/components/Settings.tsx:1 -> vscode',
      'renderer/src/components/Settings.tsx:2 -> vscode',
      'renderer/src/components/Settings.tsx:3 -> vscode',
    ]);
  });

  it('catches JSX className={...} expressions and 2nd+ classList arguments without false positives on comparisons', () => {
    const root = makeRepo({
      'plugins/vscode/ui/vscode.css': '.code-slot { position: relative; }\n.code-frame { inset: 0; }\n',
      'plugins/git/ui/git.css': '.git-row { display: flex; }\n',
      'renderer/src/components/Bypass.tsx': [
        'export function Bypass(el: HTMLElement, ok: boolean, mode: string, x: string) {',
        "  el.classList.add('active', 'code-slot');",
        "  el.classList.remove('active', 'code-frame');",
        "  el.classList.toggle('active', mode === 'git-row');",
        "  el.classList.toggle(ok ? 'active' : 'git-row', true);",
        '  return (',
        "    <div className={'code-slot'}>",
        "      <span className={ok ? 'code-frame' : 'other'} />",
        '      <span className={`git-row ${x}`} />',
        "      <span className={mode === 'code-slot' ? 'plain' : 'other'} />",
        '    </div>',
        '  );',
        '}',
      ].join('\n'),
    });

    const report = checkPluginCssBoundaries(root, new Set());
    expect(report.violations.map((v) => `${v.file}:${v.line} -> ${v.value}`)).toEqual([
      'renderer/src/components/Bypass.tsx:2 -> code-slot',
      'renderer/src/components/Bypass.tsx:3 -> code-frame',
      'renderer/src/components/Bypass.tsx:5 -> git-row',
      'renderer/src/components/Bypass.tsx:7 -> code-slot',
      'renderer/src/components/Bypass.tsx:8 -> code-frame',
      'renderer/src/components/Bypass.tsx:9 -> git-row',
    ]);
  });

  it('checks typed plugin calls and comparisons in either direction, including optional chains', () => {
    const root = makeRepo({
      'plugins/vscode/ui/index.ts': "export const id = 'vscode';\n",
      'plugins/chat/ui/index.ts': "export const id = 'chat';\n",
      'renderer/src/components/BypassIds.tsx': [
        "export const a = host?.currentPlugin?.('vscode');",
        "export const b = usePluginOn('chat' as const, machine);",
        "export const c = page === 'vscode';",
        "export const d = section !== 'chat';",
        "export const e = 'vscode' == p.id;",
        "export const f = 'chat' != a.b.plugin;",
        "export const g = 'vscode' === a.b.plugin;",
        "export const h = 'chat' === a?.b?.id;",
        "export const ok1 = otherFn(usePluginOn('other'), 'vscode');",
        "export const ok2 = 'vscode' === a.b.kind;",
        "export const ok3 = nav.page === 'chat';",
      ].join('\n'),
    });

    const report = checkCorePluginIds(root, new Set());
    expect(report.violations.map((v) => `${v.file}:${v.line} -> ${v.plugin}`)).toEqual([
      'renderer/src/components/BypassIds.tsx:1 -> vscode',
      'renderer/src/components/BypassIds.tsx:2 -> chat',
      'renderer/src/components/BypassIds.tsx:3 -> vscode',
      'renderer/src/components/BypassIds.tsx:4 -> chat',
      'renderer/src/components/BypassIds.tsx:5 -> vscode',
      'renderer/src/components/BypassIds.tsx:6 -> chat',
      'renderer/src/components/BypassIds.tsx:7 -> vscode',
      'renderer/src/components/BypassIds.tsx:8 -> chat',
    ]);
  });

  it('passes all string-level plugin boundary checks on the live repository with zero leaks in Workspace/TerminalPreviewCurtain/selectionScope', () => {
    const i18n = checkPluginI18nBoundaries(REPO_ROOT);
    const css = checkPluginCssBoundaries(REPO_ROOT);
    const ids = checkCorePluginIds(REPO_ROOT);

    expect(i18n.violations).toEqual([]);
    expect(i18n.stale).toEqual([]);
    expect(css.violations).toEqual([]);
    expect(css.stale).toEqual([]);
    expect(ids.violations).toEqual([]);
    expect(ids.stale).toEqual([]);

    // Regression checks: zero plugin-core-css and zero plugin-core-i18n leaks.
    expect(css.findings).toEqual([]);
    expect(i18n.findings).toEqual([]);
    expect(ids.findings.some((f) => f.file === 'renderer/src/components/Workspace.tsx')).toBe(false);
  });
});
