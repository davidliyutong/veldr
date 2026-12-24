import { expect, test } from 'bun:test';
import { existsSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { Session } from '#kernel/machines/transport/session.ts';
import { digest } from '#shared/plugins/archive.ts';
import type { MachineModule } from '#shared/plugins/machine.ts';
import { currentNativePlatform, pluginNativeExtractedFilename, type MachineNativePlatform } from '#shared/plugins/native.ts';
import { ChunkWriter, Op, readLine, type Reply } from '#shared/proto/agentproto/index.ts';
import { closeStream } from '#shared/proto/yamux.ts';
import { extended } from '#shared/testdata/extended.ts';
import { reapPackages } from './package-sync.ts';
import { rig, type Rig } from './testing.ts';

const first = 'a'.repeat(64);
const second = 'b'.repeat(64);
const source = Buffer.from('export const actions={read:(_,ctx)=>ctx.cachePath};');
const release: MachineModule = {
  id: 'sample',
  version: '1.0.0',
  engines: { host: '^1' },
  actions: ['read'],
  integrity: digest(source),
  size: source.length,
  digest: 'c'.repeat(64),
};

async function sync(session: Rig['session'], owner: string, entries: MachineModule[], bytes?: Buffer, nativeBytes?: Buffer) {
  const body = Buffer.from(JSON.stringify({ owner, entries }));
  const { conn, reply } = await session.open({ op: Op.PluginSync, params_length: body.length }, { body });
  try {
    if (!bytes && !nativeBytes) return reply.plugin;
    const needJs = Array.isArray(reply.plugin) ? reply.plugin : [];
    const needNative = Array.isArray(reply.plugin_native) ? reply.plugin_native : [];
    for (let i = 0; i < needJs.length; i++) {
      const writer = new ChunkWriter(conn.stream);
      await writer.write(bytes!);
      await writer.finish();
    }
    for (let i = 0; i < needNative.length; i++) {
      const writer = new ChunkWriter(conn.stream);
      await writer.write(nativeBytes!);
      await writer.finish();
    }
    return (await readLine<Reply>(conn.reader)).ok;
  } finally {
    conn.reader.release();
    closeStream(conn.stream);
  }
}

test('independent Hub leases reuse verified code, repair damage on reconnect and evict only inactive caches', async () => {
  const r = await rig();
  try {
    const other = r.connect('hub-2');
    const [server, client] = duplexPair();
    const served = r.agent.serve(server, 'hub-1', '');
    const resumed = new Session(client, () => client.destroy());
    const dir = join(r.dirs.host, 'node-plugins');
    const path = (owner: string) => join(dir, owner, release.id, release.version, release.digest, 'machine.mjs');
    expect(await sync(r.session, first, [release], source)).toBe(true);
    expect(await sync(other, second, [release], source)).toBe(true);
    if (process.platform !== 'win32') expect(statSync(path(first)).mode & 0o777).toBe(0o600);
    expect(await sync(resumed, first, [release])).toEqual([]);
    expect(await sync(r.session, first, [])).toEqual([]);
    expect(readFileSync(path(first))).toEqual(source);
    await expect(sync(other, first, [])).rejects.toThrow();
    writeFileSync(path(first), Buffer.alloc(source.length));
    const repaired = r.connect();
    expect(await sync(repaired, first, [release], source)).toBe(true);
    expect(readFileSync(path(first))).toEqual(source);
    expect(await sync(repaired, first, [])).toEqual([]);
    // A superseded SSH transport drains without receiving the newer
    // transport's uninstall. Its last lease must trigger eviction itself.
    expect(readFileSync(path(first))).toEqual(source);
    resumed.close();
    await served;
    expect(existsSync(join(dir, first, release.id))).toBe(false);
    expect(readFileSync(path(second))).toEqual(source);
    const later = new Date(Date.now() + 31 * 86400000);
    await reapPackages(r.dirs.host, () => r.agent.liveSessions(), later);
    expect(existsSync(path(second))).toBe(true);
    await reapPackages(r.dirs.host, () => [], later);
    expect(existsSync(path(second))).toBe(false);
  } finally {
    await r.close();
  }
});

test('a failed transfer never grants admission or replaces the previous release', async () => {
  const r = await rig();
  try {
    expect(await sync(r.session, first, [release], source)).toBe(true);
    const next = { ...release, digest: 'd'.repeat(64), version: '1.1.0' };
    expect(await sync(r.session, first, [next], Buffer.alloc(source.length))).toBe(false);
    await expect(sync(r.session, first, [{ ...next, engines: { host: '^99' } }])).rejects.toThrow();
    await expect(sync(r.session, first, [{ ...next, version: '../x' }])).rejects.toThrow();
    expect(await sync(r.session, first, [release])).toEqual([]);
    const request = { op: Op.Plugin, plugin: release.id, action: 'read', digest: next.digest };
    await expect(r.session.request(request)).rejects.toThrow('plugin_not_installed');
    await expect(r.session.request({ ...request, digest: release.digest, action: 'missing' })).rejects.toThrow('bad_params');
  } finally {
    await r.close();
  }
});

test('the Node refuses to install through a linked cache root', async () => {
  const r = await rig();
  try {
    symlinkSync(r.home, join(r.dirs.host, 'node-plugins'), 'dir');
    await expect(sync(r.session, first, [release])).rejects.toThrow();
    expect(existsSync(join(r.home, first))).toBe(false);
  } finally {
    await r.close();
  }
});

extended('worker startup verifies disk bytes again before running an action', async () => {
  const r = await rig();
  try {
    expect(await sync(r.session, first, [release], source)).toBe(true);
    const dir = join(r.dirs.host, 'node-plugins', first, release.id, release.version, release.digest);
    const request = { op: Op.Plugin, plugin: release.id, action: 'read', digest: release.digest };
    writeFileSync(join(dir, 'machine.mjs'), Buffer.alloc(source.length));
    await expect(r.session.request(request)).rejects.toThrow();
    const peer = r.connect();
    expect(await sync(peer, first, [release], source)).toBe(true);
    expect((await peer.request(request)).plugin).toBe(join(dir, 'cache'));
    await sync(peer, first, []);
    await expect(peer.request(request)).rejects.toThrow('plugin_not_installed');
  } finally {
    await r.close();
  }
});

test('plugin native binaries sync with SHA-256 verification, repair on tamper/symlink, and clean up on uninstall', async () => {
  const plat = currentNativePlatform();
  if (!plat || plat === 'windows-amd64') return;
  const nativeBin = Buffer.from('verified-native-addon-payload');
  const nativeRelease: MachineModule = {
    ...release,
    digest: 'e'.repeat(64),
    native: {
      [plat as MachineNativePlatform]: { integrity: digest(nativeBin), size: nativeBin.length },
    },
  };
  const r = await rig();
  try {
    // Corrupted native transfer fails admission.
    expect(await sync(r.session, first, [nativeRelease], source, Buffer.alloc(nativeBin.length, 0x11))).toBe(false);
    // Valid transfer installs both machine.mjs and native/<id>-<sha16>.node with 0700 mode.
    expect(await sync(r.session, first, [nativeRelease], source, nativeBin)).toBe(true);
    const nativeDir = join(r.dirs.host, 'node-plugins', first, nativeRelease.id, nativeRelease.version, nativeRelease.digest, 'native');
    const nativePath = join(nativeDir, pluginNativeExtractedFilename(nativeRelease.id, digest(nativeBin)));
    expect(readFileSync(nativePath)).toEqual(nativeBin);
    if (process.platform !== 'win32') {
      expect(statSync(nativeDir).mode & 0o777).toBe(0o700);
      expect(statSync(nativePath).mode & 0o777).toBe(0o700);
    }

    // Reconnect reuses verified cache (requests neither JS nor native).
    const peer = r.connect();
    expect(await sync(peer, first, [nativeRelease])).toEqual([]);

    // Tampering with native binary on disk triggers repair on reconnect.
    writeFileSync(nativePath, Buffer.alloc(nativeBin.length, 0x22));
    const repairPeer = r.connect();
    expect(await sync(repairPeer, first, [nativeRelease], undefined, nativeBin)).toBe(true);
    expect(readFileSync(nativePath)).toEqual(nativeBin);

    // Symlink at native path is rejected by O_NOFOLLOW and replaced atomically on sync.
    if (process.platform !== 'win32') {
      const decoy = join(r.home, 'decoy.node');
      writeFileSync(decoy, nativeBin);
      rmSync(nativePath);
      symlinkSync(decoy, nativePath);
      const symlinkPeer = r.connect();
      expect(await sync(symlinkPeer, first, [nativeRelease], undefined, nativeBin)).toBe(true);
      expect(readFileSync(nativePath)).toEqual(nativeBin);
    }

    // Withdrawing the plugin removes the entire release directory including native/.
    for (const s of [r.session, peer, repairPeer]) expect(await sync(s, first, [])).toEqual([]);
    const finalPeer = r.connect();
    expect(await sync(finalPeer, first, [])).toEqual([]);
  } finally {
    await r.close();
  }
});
