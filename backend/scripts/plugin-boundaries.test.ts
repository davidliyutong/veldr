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
  checkSharedChatPurity,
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

  it('forbids mobile/src from importing anything under web/src/plugins/** including platform/ and host modules', () => {
    const root = makeRepo({
      'web/src/plugins/index.ts': 'export const idx = 1;\n',
      'web/src/plugins/registry.ts': 'export const r = 1;\n',
      'web/src/plugins/platform/index.ts': 'export const p = 1;\n',
      'web/src/plugins/platform/contracts.ts': 'export const c = 1;\n',
      'web/src/plugins/chat/protocol.ts': 'export const cp = 1;\n',
      'mobile/src/a.ts': [
        "import { idx } from '../../web/src/plugins';",
        "import { r } from '../../web/src/plugins/registry.ts';",
        "import { p } from '../../web/src/plugins/platform/index.ts';",
        "import { c } from '../../web/src/plugins/platform/contracts.ts';",
        "import { cp } from '../../web/src/plugins/chat/protocol.ts';",
        'export const all = [idx, r, p, c, cp];',
      ].join('\n'),
    });

    const report = checkCoreImports(root, new Set());
    expect(report.violations.map((v) => `${v.file}:${v.line} -> ${v.target}`)).toEqual([
      'mobile/src/a.ts:1 -> index',
      'mobile/src/a.ts:2 -> registry.ts',
      'mobile/src/a.ts:3 -> platform/index.ts',
      'mobile/src/a.ts:4 -> platform/contracts.ts',
      'mobile/src/a.ts:5 -> chat/protocol.ts',
    ]);
  });

  it('passes on the live repository, every known import still there', () => {
    const report = checkCoreImports(REPO_ROOT);
    expect(report.violations).toEqual([]);
    expect(report.stale).toEqual([]);
  });
});

describe('checkSharedChatPurity', () => {
  const dirs: string[] = [];
  const makeRepo = (files: Record<string, string>): string => {
    const root = mkdtempSync(join(tmpdir(), 'veldr-shared-chat-'));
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

  it('rejects plugin, desktop host, desktop transport, portSocket, and store imports in shared chat modules', () => {
    const root = makeRepo({
      'web/src/conversation/chatProtocol.ts': [
        "import { ApiError } from '../lib/api';",
        "import { openChannel } from '../lib/transport';",
        "import { installPortSocket } from '../lib/portSocket';",
        "import { hostCaps } from '../host';",
        'export const x = [ApiError, openChannel, installPortSocket, hostCaps];',
      ].join('\n'),
      'web/src/conversation/chatSourceCore.ts': [
        "import { RETRY_RESET_MS } from '../lib/retry';",
        "import { useStore } from '../state/store';",
        "import { isPluginOn } from '../plugins/registry';",
        "import { FileExplorerService } from '../plugins/platform/contracts';",
        "import { chatApi } from '../plugins/chat/api';",
        "import { desktop } from '../host/desktop';",
        'export const y = [RETRY_RESET_MS, useStore, isPluginOn, FileExplorerService, chatApi, desktop];',
      ].join('\n'),
    });

    const report = checkSharedChatPurity(root);
    expect(report.files).toBe(2);
    expect(report.violations.map((v) => `${v.file}:${v.line} -> ${v.target}`)).toEqual([
      'web/src/conversation/chatProtocol.ts:2 -> lib/transport',
      'web/src/conversation/chatProtocol.ts:3 -> lib/portSocket',
      'web/src/conversation/chatProtocol.ts:4 -> host',
      'web/src/conversation/chatSourceCore.ts:2 -> state/store',
      'web/src/conversation/chatSourceCore.ts:3 -> plugins/registry',
      'web/src/conversation/chatSourceCore.ts:4 -> plugins/platform/contracts',
      'web/src/conversation/chatSourceCore.ts:5 -> plugins/chat/api',
      'web/src/conversation/chatSourceCore.ts:6 -> host/desktop',
    ]);
  });

  it('passes with zero violations on the live repository', () => {
    const report = checkSharedChatPurity(REPO_ROOT);
    expect(report.files).toBe(2);
    expect(report.violations).toEqual([]);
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

  it('enforces plugin i18n key prefix ownership and exempts owner, catalogs, and plugins/index', () => {
    const root = makeRepo({
      'web/src/i18n/index.ts': 'export const t = (k: string) => k;\n',
      'web/src/i18n/en.ts': "export const en = { 'pdf.nextPage': 'Next' };\n",
      'web/src/plugins/index.ts': "import { t } from '../i18n';\nexport const label = t('pdf.nextPage');\n",
      'web/src/plugins/pdf/i18n/en.ts': "export const en = { 'pdf.nextPage': 'Next', 'pdf.failed': 'Failed' } as const;\n",
      'web/src/plugins/pdf/PdfView.tsx': "import { t } from '../../i18n';\nexport const x = t('pdf.nextPage');\n",
      'web/src/plugins/pdf/__tests__/pdfView.test.tsx': "import { t } from '../../../i18n';\nexport const x = t('pdf.failed');\n",
      'web/src/plugins/git/DiffPane.tsx': "import { t } from '../../i18n';\nexport const bad = t('pdf.failed');\n",
      'web/src/components/Curtain.tsx': "import { t } from '../i18n';\nexport const leak = t('pdf.nextPage');\n",
      // Non-i18n file (no web/src/i18n import) should not false-positive on coincidental strings.
      'web/src/host/contract/ipc.ts': "export const OP = 'pdf.nextPage';\n",
    });

    const report = checkPluginI18nBoundaries(root, new Set());
    expect(report.violations.map((v) => `${v.file}:${v.line} -> ${v.value}`)).toEqual([
      'web/src/components/Curtain.tsx:2 -> pdf.nextPage',
      'web/src/plugins/git/DiffPane.tsx:2 -> pdf.failed',
    ]);
    expect(report.stale).toEqual([]);

    const withKnown = checkPluginI18nBoundaries(
      root,
      new Set(['web/src/components/Curtain.tsx -> pdf.nextPage', 'web/src/stale.ts -> pdf.old']),
    );
    expect(withKnown.violations.map((v) => v.key)).toEqual(['web/src/plugins/git/DiffPane.tsx -> pdf.failed']);
    expect(withKnown.stale).toEqual(['web/src/stale.ts -> pdf.old']);
  });

  it('enforces plugin CSS class prefix ownership across selectors, classList, and className without dotfile false positives', () => {
    const root = makeRepo({
      'web/src/styles/base.css': '.ai-logo { display: inline; }\n',
      'web/src/plugins/pdf/pdf.css': '.pdf-view { inset: 0; }\n.pdf-next { visibility: hidden; }\n',
      'web/src/plugins/git/git.css': '.git-row { display: flex; }\n',
      'web/src/plugins/pdf/PdfView.tsx': 'export const ok = \'<div className="pdf-next">\';\n',
      'web/src/plugins/pdf/__tests__/pdfView.test.tsx': "export const okTest = document.querySelector('.pdf-next');\n",
      'web/src/selectionScope.ts': "export const HIDDEN = '[hidden], .pdf-next';\n",
      'web/src/components/CoreLeak.tsx': [
        'export function Bad(el: HTMLElement) {',
        "  el.classList.contains('pdf-view');",
        "  el.closest('.pdf-future');",
        '  return <div className="git-row ai-logo" />;',
        '}',
      ].join('\n'),
      'web/src/fileIcons.tsx': "export const DOTFILE = '.git-blame-ignore-revs';\n",
    });

    const report = checkPluginCssBoundaries(root, new Set());
    expect(report.violations.map((v) => `${v.file}:${v.line} -> ${v.value}`)).toEqual([
      'web/src/components/CoreLeak.tsx:2 -> pdf-view',
      'web/src/components/CoreLeak.tsx:3 -> pdf-future',
      'web/src/components/CoreLeak.tsx:4 -> git-row',
      'web/src/selectionScope.ts:1 -> pdf-next',
    ]);
  });

  it('flags core plugin-ID string literals while exempting plugin dirs and tests', () => {
    const root = makeRepo({
      'web/src/plugins/chat/index.ts': "export const id = 'chat';\n",
      'web/src/plugins/pdf/index.ts': "export const id = 'pdf';\n",
      'web/src/plugins/chat/ChatPane.tsx': "export const ok = usePluginOn('chat');\n",
      'web/src/components/Workspace.tsx': [
        "export const a = view.plugin === 'chat';",
        "export const b = usePluginOn('pdf');",
        "export const c = 'plugins.chat.enabled';",
        "export const d = { plugin: 'pdf' };",
      ].join('\n'),
      'web/src/__tests__/workspace.test.tsx': "export const ok = view.plugin === 'chat';\n",
    });

    const report = checkCorePluginIds(root, new Set());
    expect(report.violations.map((v) => `${v.file}:${v.line} -> ${v.plugin}`)).toEqual([
      'web/src/components/Workspace.tsx:1 -> chat',
      'web/src/components/Workspace.tsx:2 -> pdf',
      'web/src/components/Workspace.tsx:3 -> chat',
      'web/src/components/Workspace.tsx:4 -> pdf',
    ]);
  });

  it('enforces PLUGIN_EXTRA_I18N_PREFIXES (vscode code.*) outside the owning plugin', () => {
    const root = makeRepo({
      'web/src/plugins/vscode/i18n/en.ts': "export const en = { 'code.title': 'VS Code', 'code.reload': 'Reload' } as const;\n",
      'web/src/plugins/vscode/CodeLayer.tsx': "import { t } from '../../i18n';\nexport const ok = t('code.title');\n",
      'web/src/components/Workspace.tsx': "import { t } from '../i18n';\nexport const leak = t('code.title');\n",
    });

    const report = checkPluginI18nBoundaries(root, new Set());
    expect(report.violations.map((v) => `${v.file}:${v.line} -> ${v.value}`)).toEqual(['web/src/components/Workspace.tsx:2 -> code.title']);
  });

  it('flags plugin-owned CSS selectors leaked into core styles/ while allowing THEME_OVERRIDE_SHEETS', () => {
    const root = makeRepo({
      'web/src/plugins/vscode/vscode.css': '.code-layer { display: block; }\n',
      'web/src/styles/panes.css': '.preview { display: flex; }\n.code-slot { position: relative; }\n',
      'web/src/styles/material.css': '.code-slot { background: red; }\n',
    });

    const report = checkPluginCssBoundaries(root, new Set());
    expect(report.violations.map((v) => `${v.file}:${v.line} -> ${v.value}`)).toEqual(['web/src/styles/panes.css:2 -> code-slot']);
  });

  it('flags .id === plugin and switch(page|plugin|id) cases without flagging target.kind switches', () => {
    const root = makeRepo({
      'web/src/plugins/vscode/index.ts': "export const id = 'vscode';\n",
      'web/src/plugins/chat/index.ts': "export const id = 'chat';\n",
      'web/src/components/Settings.tsx': [
        "export const a = p.id === 'vscode';",
        "export const b = 'vscode' !== p.id;",
        "export function f(page: string) { switch (page) { case 'vscode': return 'codeServer'; default: return page; } }",
        "export function g(target: { kind: string }) { switch (target.kind) { case 'chat': return 1; default: return 0; } }",
      ].join('\n'),
    });

    const report = checkCorePluginIds(root, new Set());
    expect(report.violations.map((v) => `${v.file}:${v.line} -> ${v.plugin}`)).toEqual([
      'web/src/components/Settings.tsx:1 -> vscode',
      'web/src/components/Settings.tsx:2 -> vscode',
      'web/src/components/Settings.tsx:3 -> vscode',
    ]);
  });

  it('catches JSX className={...} expressions and 2nd+ classList arguments without false positives on comparisons', () => {
    const root = makeRepo({
      'web/src/plugins/vscode/vscode.css': '.code-slot { position: relative; }\n.code-frame { inset: 0; }\n',
      'web/src/plugins/git/git.css': '.git-row { display: flex; }\n',
      'web/src/components/Bypass.tsx': [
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
      'web/src/components/Bypass.tsx:2 -> code-slot',
      'web/src/components/Bypass.tsx:3 -> code-frame',
      'web/src/components/Bypass.tsx:5 -> git-row',
      'web/src/components/Bypass.tsx:7 -> code-slot',
      'web/src/components/Bypass.tsx:8 -> code-frame',
      'web/src/components/Bypass.tsx:9 -> git-row',
    ]);
  });

  it('catches canUsePlugin with arbitrary 1st arg, page/section comparisons, loose right-hand ==/!=, and nested dotted targets', () => {
    const root = makeRepo({
      'web/src/plugins/vscode/index.ts': "export const id = 'vscode';\n",
      'web/src/plugins/chat/index.ts': "export const id = 'chat';\n",
      'web/src/components/BypassIds.tsx': [
        "export const a = canUsePlugin(state.caps, 'vscode');",
        "export const b = canUsePlugin(useAccess.getState().capabilities, 'chat');",
        "export const c = page === 'vscode';",
        "export const d = section !== 'chat';",
        "export const e = 'vscode' == p.id;",
        "export const f = 'chat' != a.b.plugin;",
        "export const g = 'vscode' === a.b.plugin;",
        "export const h = 'chat' === a?.b?.id;",
        "export const ok1 = otherFn(canUsePlugin(caps, 'other'), 'vscode');",
        "export const ok2 = 'vscode' === a.b.kind;",
        "export const ok3 = nav.page === 'chat';",
      ].join('\n'),
    });

    const report = checkCorePluginIds(root, new Set());
    expect(report.violations.map((v) => `${v.file}:${v.line} -> ${v.plugin}`)).toEqual([
      'web/src/components/BypassIds.tsx:1 -> vscode',
      'web/src/components/BypassIds.tsx:2 -> chat',
      'web/src/components/BypassIds.tsx:3 -> vscode',
      'web/src/components/BypassIds.tsx:4 -> chat',
      'web/src/components/BypassIds.tsx:5 -> vscode',
      'web/src/components/BypassIds.tsx:6 -> chat',
      'web/src/components/BypassIds.tsx:7 -> vscode',
      'web/src/components/BypassIds.tsx:8 -> chat',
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

    // Regression checks for the 3 fixed leaks:
    expect(css.findings).toEqual([]);
    expect(ids.findings.some((f) => f.file === 'web/src/components/Workspace.tsx')).toBe(false);
    expect(
      i18n.findings.some(
        (f) => f.file === 'web/src/components/terminalPreview/TerminalPreviewCurtain.tsx' && f.value.startsWith('agents.switchToChat.'),
      ),
    ).toBe(false);
  });
});
