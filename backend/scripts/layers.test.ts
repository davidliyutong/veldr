import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { KNOWN, checkLayers, extractImports } from './layers.ts';

const BACKEND = resolve(dirname(import.meta.path), '..');

describe('extractImports', () => {
  it('finds static, type-only, side-effect, re-exported and dynamic imports with their lines, past comments, strings and templates', () => {
    const src = [
      "// import { ignored } from '#features/a/x.ts';",
      '/* multi-line',
      "   import { alsoIgnored } from '#features/a/y.ts';",
      '*/',
      "import { a } from '#kernel/a.ts';",
      'import type {',
      '  Foo,',
      "} from '#features/b/types.ts';",
      "import { type Bar } from '#features/b/bar.ts';",
      "import '#shared/side.ts';",
      "export { x } from './x.ts';",
      "export type { T } from '../t.ts';",
      "export * from '#machine/m.ts';",
      "const lazy = () => import('#hosts/h.ts');",
      "type Dyn = import('#features/c/c.ts').Row;",
      "let v: import('node:net').Socket;",
      'const literal = "import { nope } from \'#features/d/d.ts\'";',
      'const tmpl = `import { no } from "#features/e/e.ts" ${await import("#features/f/f.ts")}`;',
      'const re = /[\'"]/g;',
      "const u = new URL('./w.ts', import.meta.url);",
      'obj.import("#features/g/g.ts");',
      "import type from 'pkg';",
    ].join('\n');

    expect(extractImports(src)).toEqual([
      { specifier: '#kernel/a.ts', line: 5, typeOnly: false },
      { specifier: '#features/b/types.ts', line: 8, typeOnly: true },
      { specifier: '#features/b/bar.ts', line: 9, typeOnly: false },
      { specifier: '#shared/side.ts', line: 10, typeOnly: false },
      { specifier: './x.ts', line: 11, typeOnly: false },
      { specifier: '../t.ts', line: 12, typeOnly: true },
      { specifier: '#machine/m.ts', line: 13, typeOnly: false },
      { specifier: '#hosts/h.ts', line: 14, typeOnly: false },
      { specifier: '#features/c/c.ts', line: 15, typeOnly: true },
      { specifier: 'node:net', line: 16, typeOnly: true },
      { specifier: '#features/f/f.ts', line: 18, typeOnly: false },
      { specifier: 'pkg', line: 22, typeOnly: false },
    ]);
  });
});

describe('checkLayers', () => {
  const dirs: string[] = [];

  const makeBackend = (files: Record<string, string>): string => {
    const root = mkdtempSync(join(tmpdir(), 'veldr-layers-'));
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

  it('allows imports of earlier layers, a feature’s protocol, types and the allowed foundations', () => {
    const root = makeBackend({
      'shared/lib/a.ts': "import { x } from 'zod';\nimport { b } from './b.ts';\nexport const a = x ?? b;\n",
      'shared/lib/b.ts': 'export const b = 1;\n',
      'kernel/k.ts': "import { a } from '#shared/lib/a.ts';\nexport const k = a;\n",
      'machine/m.ts': "import { k } from '#kernel/k.ts';\nimport { a } from '../shared/lib/a.ts';\nexport const m = k + a;\n",
      'features/git/hub.ts': [
        "import { m } from '#machine/m.ts';",
        "import { filesProtocol } from '#features/files/protocol.ts';",
        "import { deep } from '../files/machine/protocol.ts';",
        "import type { Entry } from '#features/files/types.ts';",
        "export type { Stat } from '#features/files/stat.ts';",
        "import { purposes } from '#features/providers/purpose.ts';",
        'export const g = [m, filesProtocol, deep, purposes];',
      ].join('\n'),
      'hosts/common/compose.ts': "import { g } from '#features/git/hub.ts';\nexport const c = g;\n",
      'features/chat/machine/codex/appserver.gen.ts': "import { c } from '#hosts/common/compose.ts';\n",
    });

    const report = checkLayers(root, { allowed: { 'git -> providers': 'a foundation' }, known: [] });
    expect(report.violations).toEqual([]);
    expect(report.stale).toEqual([]);
    expect(report.files).toBe(6);
  });

  it('refuses a later layer by alias or relative path, and a feature’s internals', () => {
    const root = makeBackend({
      'shared/lib/hub-worker.ts': "import type { Data } from '#hosts/common/worker.ts';\nimport { k } from '#kernel/k.ts';\n",
      'kernel/k.ts': "import { f } from '../features/files/guard.ts';\nconst m = () => import('#machine/m.ts');\n",
      'machine/m.ts': "import { g } from '#features/files/machine/guard.ts';\n",
      'features/git/hub.ts': [
        "import { agentBody } from '#features/files/body.ts';",
        "import { type Guard } from '../files/guard.ts';",
        "import { abortable } from '#hosts/bun/abortable.ts';",
      ].join('\n'),
    });

    const report = checkLayers(root, { allowed: {}, known: [] });
    expect(report.violations.map((v) => `${v.file}:${v.line} -> ${v.target}`)).toEqual([
      'features/git/hub.ts:1 -> features/files/body.ts',
      'features/git/hub.ts:2 -> features/files/guard.ts',
      'features/git/hub.ts:3 -> hosts/bun/abortable.ts',
      'kernel/k.ts:1 -> features/files/guard.ts',
      'kernel/k.ts:2 -> machine/m.ts',
      'machine/m.ts:1 -> features/files/machine/guard.ts',
      'shared/lib/hub-worker.ts:1 -> hosts/common/worker.ts',
      'shared/lib/hub-worker.ts:2 -> kernel/k.ts',
    ]);
  });

  it('exempts tests and their helpers', () => {
    const root = makeBackend({
      'kernel/routes.test.ts': "import { hostRoutes } from '#hosts/common/compose.ts';\n",
      'features/files/testdata/hub.ts': "import { abortable } from '#hosts/bun/abortable.ts';\n",
      'features/chat/testing.ts': "import { store } from '#features/ai/store.ts';\n",
    });
    expect(checkLayers(root, { allowed: {}, known: [] }).violations).toEqual([]);
  });

  it('lets KNOWN imports through, and fails on an entry no longer found', () => {
    const root = makeBackend({
      'features/deps/hub.ts': "import { CLAUDE_SDK } from '#features/chat/claudesdk.ts';\n",
    });
    const known = ['features/deps/hub.ts -> features/chat/claudesdk.ts', 'features/deps/doctor.ts -> features/ai/models/catalog.ts'];
    const report = checkLayers(root, { allowed: {}, known });
    expect(report.violations).toEqual([]);
    expect(report.stale).toEqual(['features/deps/doctor.ts -> features/ai/models/catalog.ts']);
  });

  it('forbids hosts/common/ from importing hc and chatproto wire protocols', () => {
    const root = makeBackend({
      'hosts/common/bridge.ts': [
        "import type { Conn } from '#shared/proto/hc/index.ts';",
        "import * as chat from '#shared/proto/chatproto/index.ts';",
        "import { codec } from '../../shared/proto/hc/codec.ts';",
        "import { VERSION } from '#shared/proto/agentproto/index.ts';",
        'export const x = [chat, codec, VERSION] as [unknown, unknown, unknown];',
        'export type C = Conn;',
      ].join('\n'),
      'hosts/machine/termenv.ts': "import { CORE_VARS } from '#shared/proto/hc/index.ts';\nexport const v = CORE_VARS;\n",
    });

    const report = checkLayers(root, { allowed: {}, known: [] });
    expect(report.violations.map((v) => `${v.file}:${v.line} -> ${v.target}`)).toEqual([
      'hosts/common/bridge.ts:1 -> shared/proto/hc/index.ts',
      'hosts/common/bridge.ts:2 -> shared/proto/chatproto/index.ts',
      'hosts/common/bridge.ts:3 -> shared/proto/hc/codec.ts',
    ]);
  });

  it('forbids hosts/bun/ from importing chat machine internals except oneshot-runtime and state-worker -> journal-worker', () => {
    const root = makeBackend({
      'hosts/bun/state-worker.ts': [
        "import { serveJournal } from '#features/chat/machine/host/journal-worker.ts';",
        "import { Environment } from '#features/chat/machine/host/env.ts';",
        'export const s = [serveJournal, Environment];',
      ].join('\n'),
      'hosts/bun/ai-subscriptions.ts': [
        "import { createChatOneshotRuntime } from '#features/chat/machine/oneshot-runtime.ts';",
        "import { runClaudeOneshot } from '#features/chat/machine/claude/oneshot.ts';",
        "import type { SdkSource } from '#features/chat/machine/claude/load.ts';",
        "import { runCodexOneshot } from '../../features/chat/machine/codex/oneshot.ts';",
        "import { AcpWarmPool } from '#features/chat/machine/acp/oneshot.ts';",
        "import { AgentProcesses } from '#features/chat/machine/agentproc.ts';",
        "import { SdkStore } from '#features/chat/machine/sdkstore.ts';",
        "import { runNext } from '#features/chat/machine/newadapter/oneshot.ts';",
        'export const r = [createChatOneshotRuntime, runClaudeOneshot, runCodexOneshot, AcpWarmPool, AgentProcesses, SdkStore, runNext];',
        'export type S = SdkSource;',
      ].join('\n'),
      'hosts/machine/features.ts':
        "import { claudeAdapter } from '#features/chat/machine/claude/adapter.ts';\nexport const a = claudeAdapter;\n",
    });

    const report = checkLayers(root, { allowed: {}, known: [] });
    expect(report.violations.map((v) => `${v.file}:${v.line} -> ${v.target}`)).toEqual([
      'hosts/bun/ai-subscriptions.ts:2 -> features/chat/machine/claude/oneshot.ts',
      'hosts/bun/ai-subscriptions.ts:3 -> features/chat/machine/claude/load.ts',
      'hosts/bun/ai-subscriptions.ts:4 -> features/chat/machine/codex/oneshot.ts',
      'hosts/bun/ai-subscriptions.ts:5 -> features/chat/machine/acp/oneshot.ts',
      'hosts/bun/ai-subscriptions.ts:6 -> features/chat/machine/agentproc.ts',
      'hosts/bun/ai-subscriptions.ts:7 -> features/chat/machine/sdkstore.ts',
      'hosts/bun/ai-subscriptions.ts:8 -> features/chat/machine/newadapter/oneshot.ts',
      'hosts/bun/state-worker.ts:2 -> features/chat/machine/host/env.ts',
    ]);
  });

  it('passes on the live backend, every KNOWN entry still found', () => {
    const report = checkLayers(BACKEND);
    expect(report.violations).toEqual([]);
    expect(report.stale).toEqual([]);
    expect(KNOWN.length).toBeGreaterThan(0);
    expect(report.files).toBeGreaterThan(500);
  });
});
