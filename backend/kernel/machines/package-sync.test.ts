import { test, expect } from 'bun:test';
import { digest, type Distribution } from '#shared/plugins/archive.ts';
import { encodeCatalog } from '#shared/plugins/machine.ts';
import { writeLine, type Reply } from '#shared/proto/agentproto/index.ts';
import { closeStream } from './transport/session.ts';
import { defineHubPlugin } from '../plugins/plugin.ts';
import { fakeAgent, running, testHub } from '../testing.ts';
import { SessionPackages } from './package-sync.ts';

function release(version: string) {
  const machine = Buffer.from('export const actions={read(){}}');
  const hub = Buffer.from('export function activate(){}');
  const entry: Distribution = {
    manifest: {
      format: 1,
      id: 'sample',
      version,
      engines: { host: '^1' },
      entrypoints: { hub: 'dist/hub.mjs', machine: 'dist/machine.mjs' },
      contributes: { actions: ['read'] },
      integrity: { hub: digest(hub), machine: digest(machine) },
    },
    digest: digest(Buffer.from(version)),
    modules: { machine, hub },
  };
  return { body: encodeCatalog('c'.repeat(64), [entry]), code: new Map([[entry.manifest.id, entry]]) };
}

test('turning a plugin off keeps its machine release selected until disposal finishes', async () => {
  const distribution = release('1.0.0').code.get('sample')!;
  const draining = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const plugin = defineHubPlugin({ id: 'sample', order: 1, hub: { reload: false } }, { id: 'sample', routes: [] }, (ctx) => {
    ctx.dispose(async () => {
      draining.resolve();
      await finish.promise;
    });
  });
  const { hub, settings } = testHub({ catalog: [{ ...plugin, distribution }] });
  const close = running(hub);
  try {
    await hub.ready;
    settings.set('plugins.sample.enabled', '', false);
    await draining.promise;
    expect(hub.plugins.machinePackages()).toEqual([distribution]);
    finish.resolve();
    await hub.plugins.idle();
    expect(hub.plugins.machinePackages()).toEqual([]);
    settings.set('plugins.sample.enabled', '', true);
    await hub.plugins.idle();
    expect(hub.plugins.machinePackages()).toEqual([distribution]);
  } finally {
    finish.resolve();
    await close();
  }
});

test('a Node keeps its acknowledged release during a retry and a request can finish the sync before backoff expires', async () => {
  const node = { id: 'local', label: 'Desktop', pid: 12 };
  let reject = false;
  const { session } = fakeAgent({
    async serve(header, { reader, stream }) {
      try {
        await reader.exactly(header.params_length!);
        await writeLine(stream, (reject ? { ok: false, error: 'offline' } : { ok: true, plugin: [] }) satisfies Reply);
      } finally {
        reader.release();
        closeStream(stream);
      }
    },
  });
  const packages = new SessionPackages(session);
  try {
    const first = release('1.0.0'),
      next = release('2.0.0');
    packages.select(first, () => {});
    expect(packages.status(node)).toMatchObject({ status: 'syncing', installed: [] });
    await packages.ready('sample', first.code.get('sample')!.digest);
    reject = true;
    await new Promise<void>((resolve) => packages.select(next, () => resolve()));
    expect(packages.status(node)).toMatchObject({ status: 'retrying', installed: [{ version: '1.0.0' }] });
    reject = false;
    await packages.ready('sample', next.code.get('sample')!.digest);
    expect(packages.status(node)).toMatchObject({ status: 'synced', installed: [{ version: '2.0.0' }] });
  } finally {
    session.close();
  }
  expect(packages.status(node)).toEqual({ id: 'local', label: 'Desktop', status: 'offline' });
});

test('SessionPackages streams requested platform native addons after machine modules', async () => {
  const machine = Buffer.from('export const actions={read(){}}');
  const hub = Buffer.from('export function activate(){}');
  const nativeBin = Buffer.from('fake-linux-native-addon');
  const entry: Distribution = {
    manifest: {
      format: 1,
      id: 'sample',
      version: '1.0.0',
      engines: { host: '^1' },
      entrypoints: { hub: 'dist/hub.mjs', machine: 'dist/machine.mjs' },
      contributes: { actions: ['read'] },
      native: { rust: 'native', targets: ['machine'] },
      integrity: { hub: digest(hub), machine: digest(machine) },
      nativeArtifacts: {
        'linux-amd64': {
          path: 'native/sample-linux-amd64.node',
          integrity: digest(nativeBin),
          size: nativeBin.length,
        },
      },
    },
    digest: digest(Buffer.from('1.0.0-native')),
    modules: { machine, hub },
    native: { 'linux-amd64': nativeBin },
  };
  const received: Buffer[] = [];
  const { ChunkReader } = await import('#shared/proto/agentproto/index.ts');
  const { session } = fakeAgent({
    async serve(header, { reader, stream }) {
      try {
        await reader.exactly(header.params_length!);
        await writeLine(stream, {
          ok: true,
          plugin: ['sample'],
          plugin_native: [{ id: 'sample', platform: 'linux-amd64' }],
        } satisfies Reply);
        for (let i = 0; i < 2; i++) {
          const chunks: Buffer[] = [];
          for await (const chunk of new ChunkReader(reader)) chunks.push(chunk);
          received.push(Buffer.concat(chunks));
        }
        await writeLine(stream, { ok: true, plugin: [] } satisfies Reply);
      } finally {
        reader.release();
        closeStream(stream);
      }
    },
  });
  const packages = new SessionPackages(session);
  try {
    const target = { body: encodeCatalog('c'.repeat(64), [entry]), code: new Map([[entry.manifest.id, entry]]) };
    packages.select(target, () => {});
    await packages.ready('sample', entry.digest);
    expect(received).toEqual([machine, nativeBin]);
  } finally {
    session.close();
  }
});

test('machine plugin sync rejects prototype platform keys and duplicate plugin IDs in plugin_native', async () => {
  const machine = Buffer.from('export const actions = { read() {} };');
  const hub = Buffer.from('export function activate() {}');
  const nativeBin = Buffer.from('native-bytes');
  const makeEntry = (id: string): Distribution => ({
    manifest: {
      format: 1,
      id,
      version: '1.0.0',
      engines: { host: '^1' },
      entrypoints: { machine: 'dist/machine.mjs', hub: 'dist/hub.mjs' },
      contributes: { actions: ['read'] },
      native: { rust: 'native', targets: ['machine'] },
      integrity: { machine: digest(machine), hub: digest(hub) },
      nativeArtifacts: {
        'linux-amd64': { path: `native/${id}-linux-amd64.node`, integrity: digest(nativeBin), size: nativeBin.length },
      },
    },
    digest: digest(Buffer.from(`${id}-1.0.0-proto-guard`)),
    modules: { machine, hub },
    native: { 'linux-amd64': nativeBin },
  });
  const sample = makeEntry('sample');
  const other = makeEntry('other');
  const errors: string[] = [];
  for (const badNative of [
    [{ id: 'sample', platform: 'toString' }],
    [{ id: 'sample', platform: 'constructor' }],
    [
      { id: 'sample', platform: 'linux-amd64' },
      { id: 'sample', platform: 'linux-arm64' },
    ],
  ]) {
    const { session } = fakeAgent({
      async serve(header, { reader, stream }) {
        try {
          await reader.exactly(header.params_length!);
          await writeLine(stream, { ok: true, plugin: [], plugin_native: badNative } satisfies Reply);
        } finally {
          reader.release();
          closeStream(stream);
        }
      },
    });
    const packages = new SessionPackages(session);
    try {
      const target = {
        body: encodeCatalog('d'.repeat(64), [sample, other]),
        code: new Map([
          [sample.manifest.id, sample],
          [other.manifest.id, other],
        ]),
      };
      packages.select(target, (m) => errors.push(m));
      await expect(packages.ready('sample', sample.digest)).rejects.toThrow();
    } finally {
      session.close();
    }
  }
  expect(errors.length).toBe(3);
  expect(errors.every((e) => e.includes('invalid machine native inventory'))).toBe(true);
});
