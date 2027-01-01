// 3-tier JS runtime resolution, managed js-runtime store, chat-host.mjs
// staging, and extended real
// Node (>=22.13.0) + Bun (>=1.4.0) smoke tests of the standalone chat-host.mjs bundle.
import { afterEach, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { prepareHolder } from '../../../../backend/machine/holder.ts';
import { gzipSync } from 'node:zlib';
import * as transport from '../../../../backend/kernel/agent.ts';
import { machineOf, rig } from '../../../../backend/machine/testing.ts';
import { buildChatHostBundle, SDK_MARKER, verifyChatHostBundle } from '../../../../backend/scripts/chat-host-bundle.ts';
import { JS_RUNTIME, JS_RUNTIME_DIR, type JsRuntimePlatform } from '../../../../backend/shared/artifacts/pins/js-runtime.ts';
import { ChunkWriter, readLine } from '../../../../backend/shared/proto/agentproto/index.ts';
import * as chat from '../../../../backend/shared/proto/chatproto/index.ts';
import { Reader, write } from '../../../../backend/shared/lib/streamio.ts';
import { extendedDescribe } from '../../../../backend/shared/testdata/extended.ts';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import { ZipFile } from '../../../../backend/shared/testdata/vendor/yazl.ts';
import { closeStream } from '../../../../backend/shared/proto/yamux.ts';
import { chatProtocol } from '../../protocol.ts';
import { cleanStart, restoreNodeOptions, runtimeArgv } from '../../shared/runtimecommand.ts';
import { releaseStartLockFile, tryAcquireStartLockFile } from '../host/host/runtime.ts';
import { chatMachine } from '../index.ts';
import {
  ACTIVE_JS_RUNTIME_PIN_FILE,
  CHAT_HOST_BUNDLE_ENV,
  CHAT_HOST_BUNDLE_NAME,
  JS_RUNTIME_ENV,
  JS_RUNTIME_RETENTION_MS,
  JS_RUNTIME_STAGING_MS,
  JsRuntimeStore,
  candidateRuntimePaths,
  formatRuntimeChoice,
  inspectManagedRuntime,
  probeJsRuntime,
  readActiveJsRuntimePin,
  resolveChatHostLaunch,
  stageChatHostBundle,
  writeActiveJsRuntimePin,
  type ChatHostRuntimeChoice,
  type JsRuntimeWirePin,
} from '../jsruntime.ts';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');

async function* chunks(b: Buffer, size = 4096): AsyncGenerator<Buffer> {
  for (let i = 0; i < b.length; i += size) yield b.subarray(i, i + size);
}

function makeZip(entries: ReadonlyArray<{ name: string; content: string | Buffer; mode?: number; symlink?: boolean }>): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const zf = new ZipFile();
    const out: Buffer[] = [];
    zf.outputStream.on('data', (c: Buffer) => out.push(c));
    zf.outputStream.on('error', reject);
    zf.outputStream.on('end', () => resolve(Buffer.concat(out)));
    for (const e of entries) {
      const buf = typeof e.content === 'string' ? Buffer.from(e.content, 'utf8') : e.content;
      zf.addBuffer(buf, e.name, { mode: e.symlink ? 0o120777 : (e.mode ?? 0o100755) });
    }
    zf.end();
  });
}

async function makeFakeRuntimeArchive(
  version = '1.9.1',
  platform: JsRuntimePlatform = 'darwin-arm64',
  opts: { symlink?: boolean; entryName?: string; binaryContent?: string } = {},
): Promise<{ bytes: Buffer; pin: JsRuntimeWirePin }> {
  const entry = opts.entryName ?? 'bun';
  const body = opts.binaryContent ?? `#!/bin/sh\necho ${version}\n`;
  const bytes = await makeZip([
    { name: `bun-${platform}/${entry}`, content: body, mode: 0o100755, symlink: opts.symlink },
    { name: `bun-${platform}/README.txt`, content: 'extra file ignored', mode: 0o100644 },
  ]);
  const pin: JsRuntimeWirePin = {
    version,
    platform,
    file: `bun-${platform}.zip`,
    sha256: sha256(bytes),
    sizeBytes: bytes.byteLength,
    entry,
  };
  return { bytes, pin };
}

describe('Tier 1 external JS runtime probing', () => {
  test('honors explicit ENV override first, falls back through PATH and common locations, and rejects old versions or missing node:sqlite', async () => {
    const versions: Record<string, string> = {
      '/custom/old-node': 'v22.12.0\n',
      '/usr/bin/node': 'v21.7.3\n',
      '/usr/bin/bun': '1.3.9\n',
      '/home/u/.bun/bin/bun': '1.3.0\n',
      '/home/u/.nvm/versions/node/v20.19.0/bin/node': 'v20.19.0\n',
      '/home/u/.nvm/versions/node/v22.14.0/bin/node': 'v22.14.0\n',
      '/home/u/.nvm/versions/node/v24.1.0/bin/node': 'v24.1.0\n',
      '/opt/homebrew/bin/node': 'v22.13.0\n',
    };
    const isExec = async (p: string) => p in versions;
    const execVersion = async (p: string) => versions[p] ?? null;
    const listDir = async (d: string) => {
      if (d === '/home/u/.nvm/versions/node') return ['v20.19.0', 'v22.14.0', 'v24.1.0', '../escape'];
      if (d === '/home/u/.fnm/node-versions') return ['v22.5.0'];
      return [];
    };

    // 1. Node 22.12.0 override skipped -> old PATH (bun 1.3.9) skipped -> picks newest nvm node (v24.1.0)
    const probed = await probeJsRuntime({
      env: { [JS_RUNTIME_ENV]: '/custom/old-node', PATH: '/usr/bin:/bin', HOME: '/home/u' },
      home: '/home/u',
      isExec,
      execVersion,
      listDir,
    });
    expect(probed).toEqual({ kind: 'node', bin: '/home/u/.nvm/versions/node/v24.1.0/bin/node', version: '24.1.0', source: 'common' });

    // 1b. Runtime compiled --without-sqlite fails capability probe and falls through to next candidate
    const withoutSqlite = await probeJsRuntime({
      env: { [JS_RUNTIME_ENV]: '/custom/old-node', PATH: '/usr/bin:/bin', HOME: '/home/u' },
      home: '/home/u',
      isExec,
      execVersion,
      execCapabilities: async (bin) => bin !== '/home/u/.nvm/versions/node/v24.1.0/bin/node',
      listDir,
    });
    expect(withoutSqlite).toEqual({
      kind: 'node',
      bin: '/home/u/.nvm/versions/node/v22.14.0/bin/node',
      version: '22.14.0',
      source: 'common',
    });

    // 2. Qualifying explicit override wins immediately (including auto-detected bun >= 1.4.0)
    versions['/custom/my-runtime'] = '1.4.2\n';
    const overrideRes = await probeJsRuntime({
      env: { [JS_RUNTIME_ENV]: '/custom/my-runtime', PATH: '/usr/bin', HOME: '/home/u' },
      home: '/home/u',
      isExec,
      execVersion,
      listDir,
    });
    expect(overrideRes).toEqual({ kind: 'bun', bin: '/custom/my-runtime', version: '1.4.2', source: 'env' });

    // 3. Qualifying PATH bun (>=1.4.0) wins over common locations
    versions['/usr/bin/bun'] = '1.4.0\n';
    const pathRes = await probeJsRuntime({
      env: { PATH: '/usr/bin', HOME: '/home/u' },
      home: '/home/u',
      isExec,
      execVersion,
      listDir,
    });
    expect(pathRes).toEqual({ kind: 'bun', bin: '/usr/bin/bun', version: '1.4.0', source: 'path' });
  });

  test('ignores relative, empty, or NUL-byte paths in ENV and PATH', async () => {
    const cands = await candidateRuntimePaths({
      env: { [JS_RUNTIME_ENV]: 'relative/node; rm -rf /', PATH: 'relative:/good/bin:/bad\0/bin' },
      home: '/home/u',
      listDir: async () => ['v22.0.0', '../evil', 'v23.0.0'],
    });
    expect(cands.every((c) => c.bin.startsWith('/') && !c.bin.includes('\0') && !c.bin.includes('..'))).toBe(true);
    expect(cands.map((c) => c.bin)).toContain('/good/bin/node');
    expect(cands.map((c) => c.bin)).toContain('/good/bin/bun');
    expect(cands.map((c) => c.bin)).toContain('/home/u/.bun/bin/bun');
    expect(cands.map((c) => c.bin)).toContain('/home/u/.nvm/versions/node/v23.0.0/bin/node');
    expect(cands.map((c) => c.bin)).toContain('/home/u/.fnm/node-versions/v23.0.0/installation/bin/node');
    expect(cands.map((c) => c.bin)).toContain('/home/u/.volta/bin/node');
    expect(cands.map((c) => c.bin)).toContain('/opt/homebrew/bin/node');
    expect(cands.map((c) => c.bin)).toContain('/usr/local/bin/node');
  });
});

describe('Tier 2 managed JsRuntimeStore lifecycle', () => {
  test('verifies SHA-256 before unpacking, rejects tampering and symlinks, and prunes past 14 days', async () => {
    const dir = tempDir('jsrt-store-');
    const base = join(dir, 'base');
    const { bytes, pin } = await makeFakeRuntimeArchive('1.9.1', 'darwin-arm64');
    const verifyExecutable = async () => {};
    const store = new JsRuntimeStore({ base, logger: () => {}, pin, verifyExecutable });

    expect(await store.installed()).toBe(false);

    // 1. Tampered archive rejected before unpacking
    const tampered = Buffer.from(bytes);
    tampered[tampered.length - 10] ^= 0xff;
    await expect(store.receive(chunks(tampered))).rejects.toThrow(/does not match pinned/);
    expect(existsSync(store.dir)).toBe(false);

    // 2. Symlink ZIP refused before activation
    const sym = await makeFakeRuntimeArchive('1.9.2', 'darwin-arm64', { symlink: true });
    const symStore = new JsRuntimeStore({ base, logger: () => {}, pin: sym.pin, verifyExecutable });
    await expect(symStore.receive(chunks(sym.bytes))).rejects.toThrow(/symbolic link/);
    expect(existsSync(symStore.dir)).toBe(false);

    // 3. Valid ZIP installs into <base>/deps/js-runtime/<version>/ with 0700 bin + 0600 meta
    await store.receive(chunks(bytes));
    expect(await store.installed()).toBe(true);
    expect(store.dir).toBe(join(base, JS_RUNTIME_DIR, '1.9.1'));
    expect(readdirSync(store.dir).sort()).toEqual(['.verified.json', 'bun']);
    if (process.platform !== 'win32') {
      expect(statSync(store.bin).mode & 0o777).toBe(0o700);
      expect(statSync(join(store.dir, '.verified.json')).mode & 0o777).toBe(0o600);
    }

    // 4. Tampering with the extracted binary invalidates installed()
    writeFileSync(store.bin, 'corrupted');
    expect(await store.installed()).toBe(false);
    await store.receive(chunks(bytes));
    expect(await store.installed()).toBe(true);

    // 5. Retention pruning: removes unused versions >14d and staging >24h, preserves active keep
    const root = join(base, JS_RUNTIME_DIR);
    mkdirSync(join(root, '1.0.0'));
    mkdirSync(join(root, '.install-1-abc'));
    const now = Date.now();
    const ago = (ms: number) => new Date(now - ms);
    utimesSync(join(root, '1.0.0'), ago(JS_RUNTIME_RETENTION_MS + 1000), ago(JS_RUNTIME_RETENTION_MS + 1000));
    utimesSync(join(root, '.install-1-abc'), ago(JS_RUNTIME_STAGING_MS + 1000), ago(JS_RUNTIME_STAGING_MS + 1000));
    utimesSync(store.dir, ago(JS_RUNTIME_RETENTION_MS + 1000), ago(JS_RUNTIME_RETENTION_MS + 1000));
    await store.prune(new Date(now), '1.9.1');
    expect(readdirSync(root)).toEqual(['1.9.1']);
    await store.prune(new Date(now), '');
    expect(readdirSync(root)).toEqual([]);
  });

  test('persists active override pin at 0600 and removes it on rollback to compiled pin', async () => {
    const base = tempDir('jsrt-pin-');
    const { pin } = await makeFakeRuntimeArchive('1.9.5', 'linux-amd64-musl');
    const defaultPin: JsRuntimeWirePin = {
      version: JS_RUNTIME.version,
      platform: 'linux-amd64-musl',
      file: JS_RUNTIME.artifacts['linux-amd64-musl']!.name,
      sha256: JS_RUNTIME.artifacts['linux-amd64-musl']!.sha256,
      sizeBytes: JS_RUNTIME.artifacts['linux-amd64-musl']!.sizeBytes,
      entry: 'bun',
    };
    await writeActiveJsRuntimePin(base, pin, defaultPin);
    expect(await readActiveJsRuntimePin(base)).toEqual(pin);
    if (process.platform !== 'win32') {
      expect(statSync(join(base, ACTIVE_JS_RUNTIME_PIN_FILE)).mode & 0o777).toBe(0o600);
    }
    await writeActiveJsRuntimePin(base, defaultPin, defaultPin);
    expect(existsSync(join(base, ACTIVE_JS_RUNTIME_PIN_FILE))).toBe(false);
    expect(await readActiveJsRuntimePin(base)).toBeUndefined();
  });
});

describe('chat-host.mjs staging, 3-tier resolution, and verification', () => {
  test('stages chat-host.mjs atomically with 0600 permissions from env override or carried gzip', async () => {
    const dir = tempDir('jsrt-stage-');
    const hostDir = join(dir, 'host');
    const srcBundle = join(dir, 'source-chat-host.mjs');
    const payload = 'import fs from "node:fs";\nexport const ok = true;\n';
    writeFileSync(srcBundle, payload);

    const staged = await stageChatHostBundle(hostDir, { env: { [CHAT_HOST_BUNDLE_ENV]: srcBundle } });
    expect(staged).toBe(join(hostDir, CHAT_HOST_BUNDLE_NAME));
    expect(readFileSync(staged!, 'utf8')).toBe(payload);
    if (process.platform !== 'win32') {
      expect(statSync(hostDir).mode & 0o777).toBe(0o700);
      expect(statSync(staged!).mode & 0o777).toBe(0o600);
    }

    // Embedded carried gzip path + lazy cache hit skipping gz read/gunzip + digest mismatch refusal
    const payload2 = 'import path from "node:path";\nexport const v = 2;\n';
    const gz = gzipSync(Buffer.from(payload2, 'utf8'));
    let lazyCalls = 0;
    const lazyCarried = async () => ({
      digest: sha256(payload2),
      gz: async () => {
        lazyCalls++;
        return gz;
      },
    });
    const staged2 = await stageChatHostBundle(hostDir, { env: {}, carried: lazyCarried });
    expect(readFileSync(staged2!, 'utf8')).toBe(payload2);
    expect(lazyCalls).toBe(1);

    // Subsequent call on unchanged verified file must NOT invoke lazy gz reader or gunzipSync.
    const stagedHit = await stageChatHostBundle(hostDir, { env: {}, carried: lazyCarried });
    expect(stagedHit).toBe(staged2);
    expect(lazyCalls).toBe(1);

    await expect(
      stageChatHostBundle(hostDir, {
        env: {},
        carried: async () => ({ gz, digest: '0'.repeat(64) }),
      }),
    ).rejects.toThrow(/digest mismatch/);
  });

  test('resolveChatHostLaunch selects Tier 1 -> Tier 2 -> Tier 3 fallback with explicit ChatHostRuntimeChoice', async () => {
    const dir = tempDir('jsrt-tiers-');
    const base = join(dir, 'base');
    const host = join(dir, 'host');
    const run = join(dir, 'run');
    const bundlePath = join(host, CHAT_HOST_BUNDLE_NAME);
    const { bytes, pin } = await makeFakeRuntimeArchive('1.9.1', 'darwin-arm64');
    const verifyExecutable = async () => {};
    const common = {
      base,
      host,
      run,
      home: dir,
      env: {},
      logger: () => {},
      builtinCommand: () => ['/opt/veldr'],
      stageBundle: async () => bundlePath,
      managedPin: pin,
      verifyExecutable,
    };

    // Tier 1 (system): Probed external node >= 22
    const t1System = await resolveChatHostLaunch({
      ...common,
      probeRuntime: async () => ({ kind: 'node', bin: '/usr/local/bin/node', version: '22.14.0', source: 'common' }),
    });
    expect(t1System.choice).toEqual({
      tier: 1,
      source: 'system',
      kind: 'node',
      bin: '/usr/local/bin/node',
      version: '22.14.0',
    });
    expect(t1System.argv).toEqual(cleanStart(['/usr/local/bin/node', bundlePath, '--base', base, '--run', run]));

    // Tier 1 (env): Explicit override reports source='env'
    const t1Env = await resolveChatHostLaunch({
      ...common,
      probeRuntime: async () => ({ kind: 'bun', bin: '/custom/bun', version: '1.4.2', source: 'env' }),
    });
    expect(t1Env.choice).toEqual({
      tier: 1,
      source: 'env',
      kind: 'bun',
      bin: '/custom/bun',
      version: '1.4.2',
    });

    // Tier 3: Neither Tier 1 nor Tier 2 installed -> built-in fallback (reason='no_runtime')
    const t3 = await resolveChatHostLaunch({
      ...common,
      probeRuntime: async () => null,
    });
    expect(t3.choice).toEqual({ tier: 3, source: 'builtin', kind: 'builtin', reason: 'no_runtime' });
    expect(t3.argv).toEqual(['/opt/veldr', 'chat-host', '--base', base, '--run', run, '--host', host]);
    expect(await inspectManagedRuntime({ base, logger: () => {}, managedPin: pin, verifyExecutable })).toEqual({ status: 'absent' });

    // Tier 2: Managed js-runtime installed -> launches <managed-bin> <bundle>
    const store = new JsRuntimeStore({ base, logger: () => {}, pin, verifyExecutable });
    await store.receive(chunks(bytes));
    const t2 = await resolveChatHostLaunch({
      ...common,
      probeRuntime: async () => null,
    });
    expect(t2.choice).toEqual({
      tier: 2,
      source: 'managed',
      kind: 'bun',
      bin: store.bin,
      version: '1.9.1',
    });
    expect(t2.argv).toEqual(cleanStart(runtimeArgv('bun', store.bin, bundlePath, '--base', base, '--run', run)));
    expect(await inspectManagedRuntime({ base, logger: () => {}, managedPin: pin, verifyExecutable })).toEqual({
      status: 'installed',
      kind: 'bun',
      bin: store.bin,
      version: '1.9.1',
    });

    // Tier 3 when Tier 2 managed binary is quarantined -> reason='quarantined'
    const t3Quarantined = await resolveChatHostLaunch({
      ...common,
      probeRuntime: async () => null,
      avoid: (bin) => bin === store.bin,
    });
    expect(t3Quarantined.choice).toEqual({ tier: 3, source: 'builtin', kind: 'builtin', reason: 'quarantined' });
    expect(
      await inspectManagedRuntime({
        base,
        logger: () => {},
        managedPin: pin,
        verifyExecutable,
        avoid: (bin) => bin === store.bin,
      }),
    ).toEqual({ status: 'quarantined', bin: store.bin, version: '1.9.1' });

    // Tier 3 when no standalone bundle exists (e.g. source dev run)
    const t3NoBundle = await resolveChatHostLaunch({
      ...common,
      stageBundle: async () => null,
      probeRuntime: async () => ({ kind: 'bun', bin: '/usr/local/bin/bun', version: '1.4.5', source: 'path' }),
    });
    expect(t3NoBundle.choice).toEqual({ tier: 3, source: 'builtin', kind: 'builtin', reason: 'no_bundle' });
  });

  test('formatRuntimeChoice emits one consistent startup log line across all tiers and reasons', () => {
    const cases: Array<[ChatHostRuntimeChoice, string]> = [
      [
        { tier: 1, source: 'env', kind: 'node', bin: '/opt/custom/node', version: '22.14.0' },
        'chat: runtime tier=1 source=env kind=node version=22.14.0 bin=/opt/custom/node',
      ],
      [
        { tier: 1, source: 'system', kind: 'node', bin: '/opt/homebrew/bin/node', version: '22.14.0' },
        'chat: runtime tier=1 source=system kind=node version=22.14.0 bin=/opt/homebrew/bin/node',
      ],
      [
        { tier: 2, source: 'managed', kind: 'bun', bin: '/home/u/.veldr/deps/js-runtime/1.4.0/bun', version: '1.4.0' },
        'chat: runtime tier=2 source=managed kind=bun version=1.4.0 bin=/home/u/.veldr/deps/js-runtime/1.4.0/bun',
      ],
      [
        { tier: 3, source: 'builtin', kind: 'builtin', reason: 'no_bundle' },
        'chat: runtime tier=3 source=builtin kind=builtin reason=no_bundle',
      ],
      [
        { tier: 3, source: 'builtin', kind: 'builtin', reason: 'no_runtime' },
        'chat: runtime tier=3 source=builtin kind=builtin reason=no_runtime',
      ],
      [
        { tier: 3, source: 'builtin', kind: 'builtin', reason: 'quarantined' },
        'chat: runtime tier=3 source=builtin kind=builtin reason=quarantined',
      ],
      [
        { tier: 3, source: 'builtin', kind: 'builtin', reason: 'trial_failed' },
        'chat: runtime tier=3 source=builtin kind=builtin reason=trial_failed',
      ],
    ];
    for (const [choice, expected] of cases) {
      expect(formatRuntimeChoice(choice)).toBe(expected);
    }
  });

  test('verifyChatHostBundle rejects SDK_MARKER, static Agent SDK imports, bun:* imports, Bun.* globals, and bare specifiers', () => {
    expect(() => verifyChatHostBundle('import fs from "node:fs";\nexport const x = 1;\n')).not.toThrow();
    expect(() => verifyChatHostBundle(`const s = ${JSON.stringify(SDK_MARKER)};\n`)).toThrow(/SDK_MARKER/);
    const sdkPkg = '@anthropic-ai/' + 'claude-agent-sdk';
    expect(() => verifyChatHostBundle(`import * as sdk from "${sdkPkg}";\n`)).toThrow(/claude-agent-sdk/);
    expect(() => verifyChatHostBundle('import { Database } from "bun:sqlite";\n')).toThrow(/bun:/);
    expect(() => verifyChatHostBundle('const p = Bun.spawn(["sh"]);\n')).toThrow(/Bun\./);
    expect(() => verifyChatHostBundle('import x from "lodash";\n')).toThrow(/non-node:\*/);
  });

  test.skipIf(process.platform === 'win32')(
    'chatMachine runtime & runtimeUpload actions handle Tier 1, Tier 2 upload, and offline Tier 3',
    async () => {
      const { bytes, pin } = await makeFakeRuntimeArchive('1.9.3', 'darwin-arm64');
      let probed: { kind: 'node' | 'bun'; bin: string; version: string; source: 'path' } | null = {
        kind: 'node',
        bin: '/usr/local/bin/node',
        version: '22.14.0',
        source: 'path',
      };
      const r = await rig({
        features: [
          chatMachine({
            runtimePin: pin,
            probeRuntime: async () => probed,
            verifyRuntimeExecutable: async () => {},
          }),
        ],
      });
      cleanups.push(() => r.close());
      const m = machineOf(r.session);
      const sig = AbortSignal.timeout(15_000);

      // Tier 1 ready immediately
      const r1 = await transport.call(m, chatProtocol, 'runtime', { pin }, { signal: sig });
      expect(r1).toMatchObject({ ready: true, tier: 1, kind: 'node', version: '22.14.0' });

      // Disable Tier 1 -> offline check reports not ready
      probed = null;
      const r2 = await transport.call(m, chatProtocol, 'runtime', { pin }, { signal: sig });
      expect(r2).toMatchObject({ ready: false, version: '1.9.3', platform: 'darwin-arm64' });

      // Offline verified Hub-to-machine upload via ChunkWriter
      const { conn } = await transport.open(m, chatProtocol, 'runtimeUpload', { pin }, { signal: sig });
      try {
        const cw = new ChunkWriter(conn.stream);
        await cw.write(bytes);
        await cw.finish();
        const rep = await readLine<{ ok?: boolean; error?: string }>(conn.reader);
        expect(rep).toEqual({ ok: true });
      } finally {
        conn.reader.release();
        closeStream(conn.stream);
      }

      // Subsequent runtime call reports Tier 2 managed runtime ready
      const r3 = await transport.call(m, chatProtocol, 'runtime', { pin }, { signal: sig });
      expect(r3).toMatchObject({ ready: true, tier: 2, kind: 'managed', version: '1.9.3', platform: 'darwin-arm64' });

      // Platform mismatch (e.g. Hub guessing linux-amd64 for a darwin-arm64/musl host)
      // returns host platform on runtime and rejects runtimeUpload with 400 without persisting pin.
      const wrongPin: JsRuntimeWirePin = { ...pin, platform: 'linux-amd64', file: 'bun-linux-x64-baseline.zip' };
      const rMismatch = await transport.call(m, chatProtocol, 'runtime', { pin: wrongPin }, { signal: sig });
      expect(rMismatch.ready).toBe(false);
      expect(rMismatch.platform).toBe('darwin-arm64');
      expect(rMismatch.error).toContain('does not match host platform');
      await expect(transport.open(m, chatProtocol, 'runtimeUpload', { pin: wrongPin }, { signal: sig })).rejects.toThrow(
        /does not match host platform/,
      );
    },
  );

  test.skipIf(process.platform === 'win32')(
    '.chat-start.lock publishes PID atomically via linkSync, preserves fresh empty locks, reclaims dead locks safely, and verifies inode on release',
    () => {
      const run = tempDir('chat-start-lock-');
      const lockPath = join(run, '.chat-start.lock');

      // 1. Fresh acquisition writes PID atomically and blocks concurrent acquisition.
      const held = tryAcquireStartLockFile(run, lockPath);
      expect(held).not.toBeNull();
      expect(readFileSync(lockPath, 'utf8').trim()).toBe(String(process.pid));
      expect(tryAcquireStartLockFile(run, lockPath)).toBeNull();

      // 2. Release with mismatched inode does NOT remove another holder's lock.
      releaseStartLockFile(lockPath, { dev: held!.dev, ino: held!.ino + 999999n });
      expect(existsSync(lockPath)).toBe(true);

      // 3. Release with matching (dev, ino) removes the lock cleanly.
      releaseStartLockFile(lockPath, held!);
      expect(existsSync(lockPath)).toBe(false);

      // 4. Fresh empty lock (<2s old) is treated as alive and NOT stolen.
      writeFileSync(lockPath, '', { mode: 0o600 });
      expect(tryAcquireStartLockFile(run, lockPath)).toBeNull();
      expect(existsSync(lockPath)).toBe(true);

      // 5. Stale lock (>15s old) is reclaimed via .reclaim dir and next attempt acquires it.
      const old = new Date(Date.now() - 30_000);
      utimesSync(lockPath, old, old);
      expect(tryAcquireStartLockFile(run, lockPath)).toBeNull();
      expect(existsSync(lockPath)).toBe(false);
      const reacquired = tryAcquireStartLockFile(run, lockPath);
      expect(reacquired).not.toBeNull();
      releaseStartLockFile(lockPath, reacquired!);
      expect(existsSync(lockPath)).toBe(false);

      // 6. Abandoned .chat-start.lock.reclaim (>2s old) is atomically renamed away
      // so stale lock recovery completes well inside the 10s start deadline.
      writeFileSync(lockPath, '999999\n', { mode: 0o600 });
      utimesSync(lockPath, old, old);
      const reclaimDir = join(run, '.chat-start.lock.reclaim');
      mkdirSync(reclaimDir, { mode: 0o700 });
      const oldReclaim = new Date(Date.now() - 5_000);
      utimesSync(reclaimDir, oldReclaim, oldReclaim);
      expect(tryAcquireStartLockFile(run, lockPath)).toBeNull();
      expect(existsSync(reclaimDir)).toBe(false);
      expect(tryAcquireStartLockFile(run, lockPath)).toBeNull();
      expect(existsSync(lockPath)).toBe(false);
      const recovered = tryAcquireStartLockFile(run, lockPath);
      expect(recovered).not.toBeNull();
      releaseStartLockFile(lockPath, recovered!);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'standalone/sys-fs.ts releases in-process tryLock on FileHandle.close() and handles fd reuse safely',
    async () => {
      const sfs = await import('../../../../backend/hosts/machine/standalone/sys-fs.ts');
      const dir = realpathSync(tempDir('standalone-lock-'));
      const fileA = join(dir, 'session-a.jsonl');
      const fileB = join(dir, 'session-b.jsonl');
      writeFileSync(fileA, 'a\n', { mode: 0o600 });
      writeFileSync(fileB, 'b\n', { mode: 0o600 });

      // 1. Acquire via openNoLinksAsync + tryLock, verify contention, close via fh.close(), re-acquire cleanly.
      const fh1 = await sfs.openNoLinksAsync(fileA, constants.O_RDWR | constants.O_NOFOLLOW);
      expect(sfs.tryLock(fh1.fd)).toBe(true);
      const fh2 = await sfs.openNoLinksAsync(fileA, constants.O_RDWR | constants.O_NOFOLLOW);
      expect(sfs.tryLock(fh2.fd)).toBe(false);
      await fh2.close();
      await fh1.close();

      // Re-acquiring fileA in the same process must succeed (Pi session resume),
      // and a repeated close on the already-closed fh1 must not drop fh3's lock
      // even when the OS recycles fh1's numeric fd.
      const fh3 = await sfs.openNoLinksAsync(fileA, constants.O_RDWR | constants.O_NOFOLLOW);
      expect(sfs.tryLock(fh3.fd)).toBe(true);
      await fh1.close().catch(() => {});
      const fh4 = await sfs.openNoLinksAsync(fileA, constants.O_RDWR | constants.O_NOFOLLOW);
      expect(sfs.tryLock(fh4.fd)).toBe(false);
      await fh4.close();
      await fh3.close();

      // 2. If a raw fd was closed without unlock() and OS reuses the numeric fd
      // for a different file, tryLock must prune the stale entry and lock the new inode.
      const rawA = sfs.openNoLinks(fileA, constants.O_RDWR | constants.O_NOFOLLOW);
      expect(sfs.tryLock(rawA)).toBe(true);
      const { closeSync } = await import('node:fs');
      closeSync(rawA);
      const rawB = sfs.openNoLinks(fileB, constants.O_RDWR | constants.O_NOFOLLOW);
      const rawB2 = sfs.openNoLinks(fileB, constants.O_RDWR | constants.O_NOFOLLOW);
      try {
        expect(sfs.tryLock(rawB)).toBe(true);
        // If rawB reused rawA's numeric fd, rawB's inode MUST actually be locked now!
        expect(sfs.tryLock(rawB2)).toBe(false);
        // And fileA's stale lock was pruned so fileA can be locked again.
        const fhA2 = await sfs.openNoLinksAsync(fileA, constants.O_RDWR | constants.O_NOFOLLOW);
        expect(sfs.tryLock(fhA2.fd)).toBe(true);
        await fhA2.close();
      } finally {
        sfs.closeQuietly(rawB2);
        sfs.closeQuietly(rawB);
      }
    },
  );
});

// Helper used exclusively inside extendedDescribe below (test-hygiene safe).
async function smokeChatHostRuntime(runtimeBin: string, bundlePath: string, version: string, expectedKind: 'bun' | 'node'): Promise<void> {
  const work = tempDir('ch-smoke-');
  const base = join(work, 'base');
  const run = join(work, 'run');
  mkdirSync(base, { recursive: true, mode: 0o700 });
  mkdirSync(run, { recursive: true, mode: 0o700 });

  const { digest } = await prepareHolder(dirname(bundlePath));
  const child = spawn(runtimeBin, [bundlePath, '--base', base, '--run', run, '--holder-sha256', digest], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, HOME: work },
  });
  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr += d.toString('utf8');
  });

  const sockPath = join(run, chat.SOCKET_NAME);
  try {
    const deadline = Date.now() + 15_000;
    while (!existsSync(sockPath)) {
      if (child.exitCode !== null) throw new Error(`${runtimeBin} exited early (${child.exitCode}): ${stderr}`);
      if (Date.now() > deadline) throw new Error(`${runtimeBin} did not bind ${sockPath}: ${stderr}`);
      await new Promise((r) => setTimeout(r, 50));
    }

    const roundTrip = async (req: chat.Request) => {
      const sock = connect(sockPath);
      await new Promise<void>((resolve, reject) => {
        sock.once('connect', () => resolve());
        sock.once('error', reject);
      });
      const reader = new Reader(sock);
      try {
        const hello = JSON.parse(await reader.line(64 << 10)) as {
          host: { proto: number; version: string; pid: number };
          runtime?: { kind: string; version: string };
        };
        await write(sock, chat.line(req));
        const reply = JSON.parse((await chat.readLine(reader)).toString('utf8')) as { ok: boolean; chats?: unknown[] };
        return { hello, reply };
      } finally {
        sock.destroy();
      }
    };

    const chatsRes = await roundTrip({ op: chat.Op.Chats });
    expect(chatsRes.hello.host.proto).toBe(chat.PROTO);
    expect(chatsRes.hello.host.version).toBe(version);
    expect(chatsRes.hello.host.pid).toBe(child.pid!);
    expect(chatsRes.hello.runtime?.kind).toBe(expectedKind);
    expect(chatsRes.hello.runtime?.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(chatsRes.reply.ok).toBe(true);
    expect(chatsRes.reply.chats).toEqual([]);

    const shutRes = await roundTrip({ op: chat.Op.Shutdown });
    expect(shutRes.reply.ok).toBe(true);

    const code = await new Promise<number | null>((resolve) => {
      if (child.exitCode !== null) return resolve(child.exitCode);
      child.once('exit', (c) => resolve(c));
    });
    expect(code).toBe(0);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
}

extendedDescribe.skipIf(process.platform === 'win32')('standalone ESM chat-host.mjs bundle (real Bun and Node >=22)', () => {
  test('cleanStart keeps the variables of a runtime from it, and gives NODE_OPTIONS back to the host', () => {
    const [file, ...args] = cleanStart(['/usr/bin/env']);
    const out = spawnSync(file!, args, {
      encoding: 'utf8',
      env: {
        PATH: '/usr/bin:/bin',
        NODE_OPTIONS: '--require "/a b.cjs"',
        BUN_OPTIONS: '--preload x',
        BUN_CONFIG_VERBOSE_FETCH: 'curl',
        KEEP: '1',
      },
    }).stdout;
    const env = Object.fromEntries(
      out
        .trimEnd()
        .split('\n')
        .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
    );
    expect(env.KEEP).toBe('1');
    expect(Object.keys(env).filter((k) => k === 'NODE_OPTIONS' || k.startsWith('BUN_'))).toEqual([]);
    const names = Object.keys(env).length;
    restoreNodeOptions(env);
    expect(env.NODE_OPTIONS).toBe('--require "/a b.cjs"');
    expect(Object.keys(env)).toHaveLength(names);
  });

  test('builds without SDK_MARKER or Bun APIs and serves chatproto + SQLite journal under both real Bun and real Node >=22', async () => {
    const version = 'v9.9.9-smoke';
    const bytes = await buildChatHostBundle({ version });
    verifyChatHostBundle(bytes);

    const dir = tempDir('ch-bundle-');
    const bundlePath = join(dir, CHAT_HOST_BUNDLE_NAME);
    writeFileSync(bundlePath, bytes, { mode: 0o600 });

    // 1. Always smoke-test under real Bun (current executable)
    await smokeChatHostRuntime(process.execPath, bundlePath, version, 'bun');

    // 2. Also smoke-test under real Node (>= 22) when available on this host
    const nodeBin = await probeJsRuntime({
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      home: process.env.HOME,
      isExec: async (p) => {
        if (!p.endsWith('/node')) return false;
        return existsSync(p);
      },
    });
    if (nodeBin?.kind === 'node') {
      await smokeChatHostRuntime(nodeBin.bin, bundlePath, version, 'node');
    }
  }, 30_000);
});
