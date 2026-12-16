import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { KNOWN, checkLayers } from './layers.ts';

const BACKEND = resolve(dirname(import.meta.path), '..');

describe('checkLayers', () => {
  const dirs: string[] = [];

  const makeBackend = (files: Record<string, string>): string => {
    const root = mkdtempSync(join(tmpdir(), 'veldr-layers-'));
    dirs.push(root);
    for (const [rel, content] of Object.entries(files)) {
      const abs = join(root, 'backend', rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content, 'utf8');
    }
    return join(root, 'backend');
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
      '../plugins/git/hub.ts': [
        "import { m } from '../../backend/machine/m.ts';",
        "import { filesProtocol } from '../files/protocol.ts';",
        "import { deep } from '../files/machine/protocol.ts';",
        "import type { Entry } from '../files/types.ts';",
        "export type { Stat } from '../files/stat.ts';",
        "import { purposes } from '../providers/purpose.ts';",
        'export const g = [m, filesProtocol, deep, purposes];',
      ].join('\n'),
      'hosts/common/compose.ts': "import { g } from '../../../plugins/git/hub.ts';\nexport const c = g;\n",
      '../plugins/chat/machine/codex/appserver.gen.ts': "import { c } from '#hosts/common/compose.ts';\n",
    });

    const report = checkLayers(root, { allowed: { 'git -> providers': 'a foundation' }, known: [] });
    expect(report.violations).toEqual([]);
    expect(report.stale).toEqual([]);
    expect(report.files).toBe(6);
  });

  it('refuses a later layer by alias or relative path, and a feature’s internals', () => {
    const root = makeBackend({
      'shared/lib/hub-worker.ts': "import type { Data } from '#hosts/common/worker.ts';\nimport { k } from '#kernel/k.ts';\n",
      'kernel/k.ts': "import { f } from '../../plugins/files/guard.ts';\nconst m = () => import('#machine/m.ts');\n",
      'machine/m.ts': "import { g } from '../../plugins/files/machine/guard.ts';\n",
      '../plugins/git/hub.ts': [
        "import { agentBody } from '../files/body.ts';",
        "import { type Guard } from '../files/guard.ts';",
        "import { abortable } from '../../backend/hosts/bun/abortable.ts';",
      ].join('\n'),
    });

    const report = checkLayers(root, { allowed: {}, known: [] });
    expect(report.violations.map((v) => `${v.file}:${v.line} -> ${v.target}`)).toEqual([
      '../plugins/git/hub.ts:1 -> ../plugins/files/body.ts',
      '../plugins/git/hub.ts:2 -> ../plugins/files/guard.ts',
      '../plugins/git/hub.ts:3 -> hosts/bun/abortable.ts',
      'kernel/k.ts:1 -> ../plugins/files/guard.ts',
      'kernel/k.ts:2 -> machine/m.ts',
      'machine/m.ts:1 -> ../plugins/files/machine/guard.ts',
      'shared/lib/hub-worker.ts:1 -> hosts/common/worker.ts',
      'shared/lib/hub-worker.ts:2 -> kernel/k.ts',
    ]);
  });

  it('exempts tests and their helpers', () => {
    const root = makeBackend({
      'kernel/routes.test.ts': "import { hostRoutes } from '#hosts/common/compose.ts';\n",
      '../plugins/files/testdata/hub.ts': "import { abortable } from '../../backend/hosts/bun/abortable.ts';\n",
      '../plugins/chat/testing.ts': "import { store } from '../ai/store.ts';\n",
    });
    expect(checkLayers(root, { allowed: {}, known: [] }).violations).toEqual([]);
  });

  it('lets KNOWN imports through, and fails on an entry no longer found', () => {
    const root = makeBackend({
      '../plugins/deps/hub.ts': "import { CLAUDE_SDK } from '../chat/claudesdk.ts';\n",
    });
    const known = [
      '../plugins/deps/hub.ts -> ../plugins/chat/claudesdk.ts',
      '../plugins/deps/doctor.ts -> ../plugins/ai/models/catalog.ts',
    ];
    const report = checkLayers(root, { allowed: {}, known });
    expect(report.violations).toEqual([]);
    expect(report.stale).toEqual(['../plugins/deps/doctor.ts -> ../plugins/ai/models/catalog.ts']);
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
        "import { serveJournal } from '../../../plugins/chat/machine/host/journal-worker.ts';",
        "import { Environment } from '../../../plugins/chat/machine/host/env.ts';",
        'export const s = [serveJournal, Environment];',
      ].join('\n'),
      'hosts/bun/ai-subscriptions.ts': [
        "import { createChatOneshotRuntime } from '../../../plugins/chat/machine/oneshot-runtime.ts';",
        "import { runClaudeOneshot } from '../../../plugins/chat/machine/claude/oneshot.ts';",
        "import type { SdkSource } from '../../../plugins/chat/machine/claude/load.ts';",
        "import { runCodexOneshot } from '../../../plugins/chat/machine/codex/oneshot.ts';",
        "import { AcpWarmPool } from '../../../plugins/chat/machine/acp/oneshot.ts';",
        "import { AgentProcesses } from '../../../plugins/chat/machine/agentproc.ts';",
        "import { SdkStore } from '../../../plugins/chat/machine/sdkstore.ts';",
        "import { runNext } from '../../../plugins/chat/machine/newadapter/oneshot.ts';",
        'export const r = [createChatOneshotRuntime, runClaudeOneshot, runCodexOneshot, AcpWarmPool, AgentProcesses, SdkStore, runNext];',
        'export type S = SdkSource;',
      ].join('\n'),
      'hosts/machine/features.ts':
        "import { claudeAdapter } from '../../../plugins/chat/machine/claude/adapter.ts';\nexport const a = claudeAdapter;\n",
    });

    const report = checkLayers(root, { allowed: {}, known: [] });
    expect(report.violations.map((v) => `${v.file}:${v.line} -> ${v.target}`)).toEqual([
      'hosts/bun/ai-subscriptions.ts:2 -> ../plugins/chat/machine/claude/oneshot.ts',
      'hosts/bun/ai-subscriptions.ts:3 -> ../plugins/chat/machine/claude/load.ts',
      'hosts/bun/ai-subscriptions.ts:4 -> ../plugins/chat/machine/codex/oneshot.ts',
      'hosts/bun/ai-subscriptions.ts:5 -> ../plugins/chat/machine/acp/oneshot.ts',
      'hosts/bun/ai-subscriptions.ts:6 -> ../plugins/chat/machine/agentproc.ts',
      'hosts/bun/ai-subscriptions.ts:7 -> ../plugins/chat/machine/sdkstore.ts',
      'hosts/bun/ai-subscriptions.ts:8 -> ../plugins/chat/machine/newadapter/oneshot.ts',
      'hosts/bun/state-worker.ts:2 -> ../plugins/chat/machine/host/env.ts',
    ]);
  });

  it('keeps relocated server modules in the feature layer and separate from the renderer', () => {
    const root = makeBackend({
      'kernel/bad.ts': "import '../../plugins/demo/hub/index.ts';",
      '../plugins/demo/build.ts': "import './ui/helper.ts';",
      '../plugins/demo/hub/index.ts': [
        "import '../../../backend/shared/util.ts';",
        "import '../../second/protocol.ts';",
        "import '../../second/hub/private.ts';",
        "import '../ui/index.ts';",
        "import '../../../backend/hosts/common/compose.ts';",
        "import '../build.ts';",
      ].join('\n'),
    });
    const report = checkLayers(root, { known: [] });
    expect(report.violations.map((v) => v.line).sort()).toEqual([1, 3, 4, 5, 6]);
  });

  it('enforces hublink layers across nested imports, aliases, dynamic imports and re-exports', () => {
    const root = makeBackend({
      'shared/proto/hublink/bridge/stream.ts': [
        "import type { Channel } from '../../channel';",
        "import '../transport';",
        "const read = () => import(\n'#shared/proto/hublink/framing.ts');",
        "export * from '.././index.js';",
      ].join('\n'),
      'shared/proto/hublink-transports/rtc.ts': "import '../lengthPrefix'; import 'ws'; import '../hublink/session';",
      'shared/proto/hublink/socket.ts': "import './framing'; import 'node:net'; import './noise';",
      'shared/proto/lengthPrefix.ts': "import 'ws';",
    });
    expect(checkLayers(root, { known: [] }).violations.map((v) => v.specifier)).toEqual([
      '../hublink/session',
      '#shared/proto/hublink/framing.ts',
      '.././index.js',
      './noise',
      'ws',
    ]);
  });

  it('passes on the live backend with zero allowlisted layer violations', () => {
    const report = checkLayers(BACKEND);
    expect(report.violations).toEqual([]);
    expect(report.stale).toEqual([]);
    expect(KNOWN).toEqual([]);
    expect(report.files).toBeGreaterThan(500);
  });
});
