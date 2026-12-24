// Hub-side RuntimeProvision tests over the real in-process machine rig:
//   - Tier 1 external runtime ready (zero downloads/uploads)
//   - Machine online self-download (loopback HTTP server, SHA-256 verified)
//   - Offline Hub-to-machine upload from --seed-dir and deps ArtifactStore
//   - Tampered seed rejection, musl platform matching, offline Tier 3 fallback
//   - Dynamic pin override invalidating cached session readiness
import * as transport from '../../../../backend/kernel/agent.ts';
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Machine } from '../../../../backend/kernel/machines/machine.ts';
import { defineMachine } from '../../../../backend/machine/feature.ts';
import { machineOf, rig } from '../../../../backend/machine/testing.ts';
import type { Session } from '../../../../backend/kernel/machines/transport/session.ts';
import {
  detectHostJsRuntimePlatform,
  jsRuntimeBin,
  type JsRuntimePlatform,
  type JsRuntimeRelease,
} from '../../../../backend/shared/artifacts/pins/js-runtime.ts';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import { ZipFile } from '../../../../backend/shared/testdata/vendor/yazl.ts';
import { chatMachine } from '../../machine/index.ts';
import type { JsRuntimeWirePin } from '../../machine/jsruntime.ts';
import { fakeRegistry } from '../../machine/__tests__/testdata/sdk.ts';
import { chatProtocol } from '../../protocol.ts';
import { RUNTIME_RECHECK_MS, RuntimeProvision } from '../runtimeprovision.ts';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const sig = () => AbortSignal.timeout(30_000);
const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

function makeRuntimeZip(version: string, plat: JsRuntimePlatform): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const zf = new ZipFile();
    const out: Buffer[] = [];
    zf.outputStream.on('data', (c: Buffer) => out.push(c));
    zf.outputStream.on('error', reject);
    zf.outputStream.on('end', () => resolve(Buffer.concat(out)));
    zf.addBuffer(Buffer.from(`#!/bin/sh\necho ${version}\n`, 'utf8'), `bun-${plat}/bun`, { mode: 0o100755 });
    zf.end();
  });
}

function hostPlatformInfo(): { plat: JsRuntimePlatform; info: { os: string; arch: string; libc?: 'musl' } } {
  const plat = detectHostJsRuntimePlatform() ?? 'darwin-arm64';
  const [os, arch, libc] = plat.split('-');
  return { plat, info: { os, arch, ...(libc === 'musl' ? { libc: 'musl' as const } : {}) } };
}

function makeMachine(s: Session, id: string, info: { os: string; arch: string; libc?: 'musl' } = hostPlatformInfo().info): Machine {
  const base = machineOf(s);
  return Object.assign(base, {
    id,
    label: `machine ${id}`,
    connected: true,
    live: () => s,
    state: () => ({
      id,
      label: `machine ${id}`,
      kind: 'ssh',
      enabled: true,
      status: 'ready',
      updated_at: Date.now(),
      platform: `${info.os}/${info.arch}`,
      info: { version: 'dev', hostname: id, home: '/tmp', user: 'u', ...info },
    }),
  }) as unknown as Machine;
}

describe.skipIf(process.platform === 'win32')('Hub RuntimeProvision (js-runtime lifecycle)', () => {
  test('returns ready immediately when Tier 1 external runtime exists on machine without downloading', async () => {
    const dir = tempDir('rtp-t1-');
    const reg = fakeRegistry({ files: new Map() });
    cleanups.push(reg.stop);
    const { plat, info } = hostPlatformInfo();
    const bytes = await makeRuntimeZip('1.9.1', plat);
    const rel: JsRuntimeRelease = {
      version: '1.9.1',
      urlTemplate: `${reg.url}/{version}/{file}`,
      artifacts: { [plat]: { name: `bun-${plat}.zip`, sha256: sha256(bytes), sizeBytes: bytes.byteLength } },
    };
    const r = await rig({
      features: [
        chatMachine({
          probeRuntime: async () => ({ kind: 'node', bin: '/opt/homebrew/bin/node', version: '24.0.0', source: 'common' }),
          verifyRuntimeExecutable: async () => {},
        }),
      ],
    });
    cleanups.push(() => r.close());
    const m = makeMachine(r.session, 'm-t1', info);
    const prov = new RuntimeProvision({ transport, cacheDir: join(dir, 'cache'), release: rel, logger: () => {} });
    expect(await prov.ensure(m, sig())).toBe(true);
    expect(reg.hits).toEqual([]);
  });

  test('machine downloads verified archive online and caches readiness for RUNTIME_RECHECK_MS', async () => {
    const dir = tempDir('rtp-online-');
    const { plat, info } = hostPlatformInfo();
    const bytes = await makeRuntimeZip('1.9.2', plat);
    const file = `bun-${plat}.zip`;
    const reg = fakeRegistry({ files: new Map([[file, bytes]]) });
    cleanups.push(reg.stop);
    const rel: JsRuntimeRelease = {
      version: '1.9.2',
      urlTemplate: `${reg.url}/releases/-/{file}`,
      artifacts: { [plat]: { name: file, sha256: sha256(bytes), sizeBytes: bytes.byteLength } },
    };
    const r = await rig({
      features: [
        chatMachine({
          probeRuntime: async () => null,
          verifyRuntimeExecutable: async () => {},
        }),
      ],
    });
    cleanups.push(() => r.close());
    const m = makeMachine(r.session, 'm-online', info);
    let now = Date.now();
    const prov = new RuntimeProvision({ transport, cacheDir: join(dir, 'cache'), release: rel, logger: () => {}, now: () => now });
    expect(await prov.ensure(m, sig())).toBe(true);
    expect(existsSync(jsRuntimeBin(r.dirs.base, '1.9.2'))).toBe(true);
    expect(reg.hits.length).toBe(1);

    // Within recheck window: cached, zero additional requests
    expect(await prov.ensure(m, sig())).toBe(true);
    expect(reg.hits.length).toBe(1);

    // Past recheck window: machine verifies installed copy, still zero re-downloads
    now += RUNTIME_RECHECK_MS + 1000;
    expect(await prov.ensure(m, sig())).toBe(true);
    expect(reg.hits.length).toBe(1);
  });

  test('offline Hub uploads verified archive from --seed-dir / deps ArtifactStore, refuses tampered seeds, and falls back gracefully when absent', async () => {
    const dir = tempDir('rtp-offline-');
    const seedDir = join(dir, 'seed');
    const extraDir = join(dir, 'deps-store');
    mkdirSync(seedDir);
    mkdirSync(extraDir);

    const { plat } = hostPlatformInfo();
    const wrongPlat: JsRuntimePlatform = plat === 'linux-amd64-musl' ? 'darwin-arm64' : 'linux-amd64-musl';
    const [wrongOs, wrongArch, wrongLibc] = wrongPlat.split('-');
    const bytes = await makeRuntimeZip('1.9.3', plat);
    const file = `bun-${plat}.zip`;
    const rel: JsRuntimeRelease = {
      version: '1.9.3',
      urlTemplate: 'https://invalid.example/{version}/{file}',
      artifacts: {
        [wrongPlat]: { name: `bun-${wrongPlat}.zip`, sha256: '0'.repeat(64) },
        [plat]: { name: file, sha256: sha256(bytes), sizeBytes: bytes.byteLength },
      },
    };

    const r = await rig({
      features: [
        chatMachine({
          probeRuntime: async () => null,
          verifyRuntimeExecutable: async () => {},
        }),
      ],
    });
    cleanups.push(() => r.close());
    // Intentionally supply a mismatched initial machine platform so the real
    // chatMachine refuses the wrong pin and reports its true host platform.
    const m = makeMachine(r.session, 'm-offline', {
      os: wrongOs,
      arch: wrongArch,
      ...(wrongLibc === 'musl' ? { libc: 'musl' as const } : {}),
    });

    // 1. Offline with no seed -> returns false gracefully (Tier 3 built-in fallback), never throws
    const logs: string[] = [];
    const provMissing = new RuntimeProvision({
      transport,
      seedDirs: [seedDir],
      cacheDir: join(dir, 'cache1'),
      offline: true,
      release: rel,
      logger: (l) => logs.push(l),
    });
    expect(await provMissing.ensure(m, sig())).toBe(false);
    expect(logs.some((l) => l.includes('fell back to built-in chat-host'))).toBe(true);

    // 2. Tampered seed in --seed-dir is refused, then valid copy in extraSeedDirs (deps ArtifactStore) succeeds!
    const bad = Buffer.from(bytes);
    bad[bad.length - 8] ^= 0xff;
    writeFileSync(join(seedDir, file), bad);
    writeFileSync(join(extraDir, file), bytes);

    const provUpload = new RuntimeProvision({
      transport,
      seedDirs: [seedDir],
      extraSeedDirs: () => [extraDir],
      cacheDir: join(dir, 'cache2'),
      offline: true,
      release: rel,
      logger: (l) => logs.push(l),
    });
    expect(await provUpload.ensure(m, sig())).toBe(true);
    expect(existsSync(jsRuntimeBin(r.dirs.base, '1.9.3'))).toBe(true);
    expect(logs.some((l) => l.includes('refused'))).toBe(true);
  });

  test('honors machine-reported musl platform and re-provisions when dynamic release pin changes', async () => {
    const dir = tempDir('rtp-dyn-');
    const seedDir = join(dir, 'seed');
    mkdirSync(seedDir);

    const b1 = await makeRuntimeZip('1.9.4', 'linux-arm64-musl');
    const b2 = await makeRuntimeZip('1.9.5', 'linux-arm64-musl');
    writeFileSync(join(seedDir, 'bun-v1.zip'), b1);
    writeFileSync(join(seedDir, 'bun-v2.zip'), b2);

    let current: JsRuntimeRelease = {
      version: '1.9.4',
      urlTemplate: 'https://invalid.example/{file}',
      artifacts: {
        'linux-arm64': { name: 'bun-glibc.zip', sha256: '0'.repeat(64) },
        'linux-arm64-musl': { name: 'bun-v1.zip', sha256: sha256(b1), sizeBytes: b1.byteLength },
      },
    };

    const uploadedPins: JsRuntimeWirePin[] = [];
    const customMachine = defineMachine(chatProtocol, () => ({
      actions: {
        open: async () => {},
        restart: async () => {
          throw new Error('unused');
        },
        sdk: async () => ({ installed: true }),
        sdkUpload: async () => {},
        runtime: async () => ({ ready: false, platform: 'linux-arm64-musl' }),
        runtimeUpload: async (p, _ctx, s) => {
          await s.reply();
          if (p.pin) uploadedPins.push(p.pin as JsRuntimeWirePin);
          s.reader.release().resume();
          const { writeLine } = await import('../../../../backend/shared/proto/agentproto/index.ts');
          await writeLine(s.stream, { ok: true });
        },
      },
    }));
    const r = await rig({ features: [customMachine] });
    cleanups.push(() => r.close());
    // Machine info omits libc, but machine's runtime action reports linux-arm64-musl
    const m = makeMachine(r.session, 'm-dyn', { os: 'linux', arch: 'arm64' });

    const prov = new RuntimeProvision({
      transport,
      seedDirs: [seedDir],
      cacheDir: join(dir, 'cache'),
      offline: true,
      resolveRelease: () => current,
      logger: () => {},
    });

    expect(await prov.ensure(m, sig())).toBe(true);
    expect(uploadedPins.map((p) => `${p.version}:${p.platform}`)).toEqual(['1.9.4:linux-arm64-musl']);

    // Pin update invalidates cached readiness immediately
    current = {
      version: '1.9.5',
      urlTemplate: 'https://invalid.example/{file}',
      artifacts: {
        'linux-arm64': { name: 'bun-glibc.zip', sha256: '0'.repeat(64) },
        'linux-arm64-musl': { name: 'bun-v2.zip', sha256: sha256(b2), sizeBytes: b2.byteLength },
      },
    };
    expect(await prov.ensure(m, sig())).toBe(true);
    expect(uploadedPins.map((p) => `${p.version}:${p.platform}`)).toEqual(['1.9.4:linux-arm64-musl', '1.9.5:linux-arm64-musl']);
  });

  test('retries chat.runtime once with corrected platform pin before uploading from Hub', async () => {
    const dir = tempDir('rtp-retry-');
    const b1 = await makeRuntimeZip('1.9.6', 'linux-arm64-musl');
    const rel: JsRuntimeRelease = {
      version: '1.9.6',
      urlTemplate: 'https://invalid.example/{file}',
      artifacts: {
        'linux-arm64': { name: 'bun-glibc.zip', sha256: '0'.repeat(64) },
        'linux-arm64-musl': { name: 'bun-musl.zip', sha256: sha256(b1), sizeBytes: b1.byteLength },
      },
    };
    const runtimePins: string[] = [];
    let uploads = 0;
    const customMachine = defineMachine(chatProtocol, () => ({
      actions: {
        open: async () => {},
        restart: async () => {
          throw new Error('unused');
        },
        sdk: async () => ({ installed: true }),
        sdkUpload: async () => {},
        runtime: async (p) => {
          const plat = (p.pin as JsRuntimeWirePin | undefined)?.platform ?? 'none';
          runtimePins.push(plat);
          if (plat === 'linux-arm64-musl') return { ready: true, tier: 2, kind: 'managed', platform: 'linux-arm64-musl' };
          return { ready: false, platform: 'linux-arm64-musl' };
        },
        runtimeUpload: async () => {
          uploads++;
        },
      },
    }));
    const r = await rig({ features: [customMachine] });
    cleanups.push(() => r.close());
    const m = makeMachine(r.session, 'm-musl-installed', { os: 'linux', arch: 'arm64' });
    const prov = new RuntimeProvision({ transport, cacheDir: join(dir, 'cache'), offline: true, release: rel, logger: () => {} });
    expect(await prov.ensure(m, sig())).toBe(true);
    expect(runtimePins).toEqual(['linux-arm64', 'linux-arm64-musl']);
    expect(uploads).toBe(0);
  });
});
