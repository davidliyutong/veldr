import { expect, test } from 'bun:test';
import { rejects } from 'node:assert/strict';
import { buffer } from 'node:stream/consumers';
import { join } from 'node:path';
import { existsSync, readdirSync, renameSync, statSync, readFileSync, writeFileSync } from 'node:fs';
import { Database } from 'bun:sqlite';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { hostDir } from '#shared/host/hostdirs.ts';
import { registryMessage, rootMessage, type RootChain } from '#shared/plugins/trust.ts';
import { publicBytes, signPlugin, signatureFile } from '#shared/plugins/signing.ts';
import { ZipFile } from 'yazl';
import { runDir } from '#shared/host/hostdirs.ts';
import { write } from '#shared/host/userfile.ts';
import { tempDir, removeAtEnd } from '#shared/testdata/tempdir.ts';
import { extended } from '#shared/testdata/extended.ts';
import { digest, readPackage } from '#shared/plugins/archive.ts';
import { installationStore } from '#shared/plugins/installed.ts';
import { running, testHub, testPeer, TEST_HOST, TEST_ORIGIN } from '#kernel/testing.ts';
import { testExtensionHost } from '#kernel/plugins/extensions/testing.ts';
import { PackageFailure } from '#kernel/plugins/packages/management.ts';
import { restartRequest, packageRoutes, type PackageChange, type PackageSnapshot } from '../../../packages/hub-contract/src/plugins.ts';
import { builtins } from '../common/source-fixtures.ts';
import { PluginPackages } from '../common/plugin-packages.ts';
import { selectSource } from '../common/plugin-sources.ts';
import { requestPackages, servePackages } from '../common/plugin-control.ts';
import { pluginPaths } from '#shared/plugins/storage.ts';
import { currentNativePlatform, pluginNativeExtractedFilename, pluginNativeFile, pluginNativeZipPath } from '#shared/plugins/native.ts';
import { REPO_ROOT } from '#shared/lib/repo.ts';
import { initPlugin } from './plugin-cli.ts';
import { checkModule, packPlugin, openSigningKey, generateSigningKey } from './plugin-build.ts';

const publisher = generateKeyPairSync('ed25519').privateKey;
const archive = (
  version: string,
  options: {
    key?: KeyObject | null;
    damage?: 'key' | 'signature' | 'manifest' | 'module' | 'missing';
    id?: string;
    host?: string;
    dependencies?: Record<string, string>;
    reload?: boolean;
    defaultOff?: boolean;
    code?: string;
    routes?: string[];
    capabilities?: string[];
  } = {},
) => {
  const zip = new ZipFile();
  const code = Buffer.from(
    options.code ??
      `export function activate(ctx) {
    ctx.http.api.get('/', (c) => c.json({ version: '${version}', setting: ctx.settings.bool('sample.enabled') }));
  }`,
  );
  const key = options.key === undefined ? publisher : options.key;
  const manifest = {
    signingKey: (key && options.damage !== 'key' && publicBytes(key).toString('base64')) || undefined,
    format: 1,
    id: options.id ?? 'sample',
    version,
    engines: { host: options.host ?? '^1' },
    dependencies: options.dependencies,
    hub: { host: 'extension', reload: options.reload ?? false, defaultOff: options.defaultOff },
    entrypoints: { hub: 'dist/hub.mjs' },
    integrity: { hub: digest(code) },
    contributes: {
      capabilities: options.capabilities,
      routes: (options.routes ?? ['/']).map((path) => ({ method: 'GET', path })),
      settings: { [(options.id ?? 'sample') + '.enabled']: true },
    },
  };
  const raw = Buffer.from(JSON.stringify(manifest));
  zip.addBuffer(options.damage === 'manifest' ? Buffer.concat([raw, Buffer.from(' ')]) : raw, 'manifest.json', { compress: false });
  if (key && options.damage !== 'missing')
    zip.addBuffer(options.damage === 'signature' ? Buffer.alloc(64) : signPlugin(raw, key), signatureFile, { compress: false });
  zip.addBuffer(options.damage === 'module' ? Buffer.from('export function activate() {}') : code, manifest.entrypoints.hub, {
    compress: false,
  });
  const result = buffer(zip.outputStream);
  zip.end();
  return result;
};

const manager = (base: string) => new PluginPackages(base, [], checkModule);
async function live(base: string, headless = false, packages = manager(base)) {
  const fixture = testHub({
    packages: { manager: packages, headless },
    catalog: [],
    storage: { hubId: 'test', settingsPath: join(base, 'settings.json') },
    extensionHost: testExtensionHost(new Map()),
  });
  const { hub } = fixture;
  const close = running(hub);
  try {
    await hub.ready;
    const warnings: unknown[] = [];
    await packages.restore(hub.plugins, (e) => warnings.push(e));
    return { ...fixture, packages, close, warnings, read: async () => (await fixture.request('GET', '/api/p/sample')).json() };
  } catch (error) {
    await close();
    throw error;
  }
}

test('unsigned approval belongs to one archive, while the verified signing key survives restarts and pending updates', async () => {
  const base = tempDir('pkg-signer-');
  const offline = manager(base);
  const unsigned = await archive('1.0.0', { key: null, reload: true });
  await rejects(offline.run({ action: 'install' }, unsigned), new RegExp('--allow-unsigned ' + digest(unsigned)));
  await rejects(offline.run({ action: 'install', unsigned: digest(unsigned) }, await archive('1.0.1', { key: null })), {
    issue: 'unsigned',
  });
  for (const damage of ['key', 'signature', 'manifest', 'module', 'missing'] as const) {
    const altered = await archive('1.0.0', { damage });
    await rejects(offline.run({ action: 'install', unsigned: digest(altered) }, altered), damage === 'module' ? /mismatched/ : /signature/);
  }
  await rejects(offline.run({ action: 'install', unsigned: digest(unsigned) }, await archive('1.0.1')), { issue: 'changed' });
  expect(installationStore(base).list()).toHaveLength(0);
  await offline.run({ action: 'install', unsigned: digest(unsigned) }, unsigned);
  const signed = await archive('2.0.0', { reload: true });
  const fingerprint = digest(publicBytes(publisher));
  const candidates = [await archive('3.0.0', { key: null }), await archive('3.0.0', { key: generateKeyPairSync('ed25519').privateKey })];
  const liveHub = await live(base);
  try {
    const pending = await liveHub.packages.run({ action: 'update' }, signed);
    expect(pending.plugins[0]).toMatchObject({ signer: null, nextSigner: fingerprint, pending: 'replace' });
    for (const bytes of candidates)
      await rejects(liveHub.packages.run({ action: 'update', unsigned: digest(bytes) }, bytes), { issue: 'signer_changed' });
  } finally {
    await liveHub.close();
  }
  const cold = await live(base);
  try {
    expect(cold.warnings).toEqual([]);
    expect(cold.packages.installed()[0]).toMatchObject({ version: '2.0.0', signer: fingerprint });
    for (const bytes of candidates)
      await rejects(cold.packages.run({ action: 'update', unsigned: digest(bytes) }, bytes), { issue: 'signer_changed' });
    expect(await cold.read()).toMatchObject({ version: '2.0.0' });
  } finally {
    await cold.close();
  }
});

test('a paired session cannot approve desktop code, and a stale review cannot replace the bytes the user saw', async () => {
  const base = tempDir('pkg-review-');
  const { hub, request, packages, close } = await live(base);
  try {
    const zip = await archive('1.0.0', { key: null });
    const hash = digest(zip);
    const read = async () => (await (await request('GET', packageRoutes.device, { desktop: true })).json()) as PackageSnapshot;
    const { hubId, bootId, catalogRevision } = await read();
    const initial: PackageChange = {
      hubId,
      bootId,
      catalogRevision,
      id: 'sample',
      previous: null,
      pending: null,
      digest: hash,
      action: 'install',
      unsigned: hash,
    };
    const send = (path: string, review: PackageChange, desktop: boolean, body = zip) =>
      hub.fetch(
        new Request(TEST_ORIGIN + path, {
          method: 'POST',
          body,
          headers: { Host: TEST_HOST, 'X-Plugin-Review': JSON.stringify(review), 'X-Same-Host': 'true' },
        }),
        testPeer({ desktop }),
      );
    expect((await request('GET', packageRoutes.device)).status).toBe(404);
    expect(await (await request('GET', packageRoutes.workspace)).json()).toMatchObject({ canChange: false });
    for (const path of Object.values(packageRoutes)) expect((await send(path, initial, false)).status).toBe(404);
    const addDirectory = (path: string, desktop: boolean, revision: number) =>
      request('POST', path + '/sources', {
        desktop,
        body: JSON.stringify({ hubId, bootId, catalogRevision: revision, request: { action: 'addSource', directory: base } }),
      });
    for (const path of [packageRoutes.device, packageRoutes.workspace]) {
      expect((await addDirectory(path, false, catalogRevision)).status).toBe(404);
      expect((await addDirectory(path, true, catalogRevision + 1)).status).toBe(409);
    }
    expect(await packages.sources({ action: 'sources' })).toEqual([]);
    expect(await (await send(packageRoutes.inspect, initial, true)).json()).toMatchObject({ signer: null, digest: hash });
    expect(await (await send(packageRoutes.device, { ...initial, unsigned: undefined }, true)).json()).toEqual({ error: 'unsigned' });
    for (const review of [
      { ...initial, id: 'other' },
      { ...initial, bootId: 'prior' },
      { ...initial, hubId: 'elsewhere' },
      { ...initial, pending: 'remove' },
      { ...initial, previous: hash },
    ])
      expect(await (await send(packageRoutes.device, review, true)).json()).toEqual({ error: 'changed' });
    expect(await (await send(packageRoutes.device, initial, true, await archive('1.1.0'))).json()).toEqual({ error: 'changed' });
    expect(packages.installed()).toEqual([]);
    expect(await (await send(packageRoutes.workspace, initial, true)).json()).toEqual({ ok: true });
    expect(await (await send(packageRoutes.device, initial, true)).json()).toEqual({ error: 'changed' });
    const review: PackageChange = {
      hubId,
      bootId,
      catalogRevision: (await read()).catalogRevision,
      id: 'sample',
      previous: hash,
      pending: null,
      digest: null,
      action: 'uninstall',
    };
    await packages.run({ action: 'install' }, await archive('1.0.0', { id: 'additional' }));
    expect(await (await send(packageRoutes.device, review, true)).json()).toEqual({ error: 'changed' });
    expect(packages.installed().map((p) => p.id)).toEqual(['additional', 'sample']);
  } finally {
    await close();
  }
});

test('offline admission rejects unsupported hosts, reserved claims and route conflicts before writing', async () => {
  const offline = manager(tempDir('pkg-admission-'));
  await rejects(offline.run({ action: 'install' }, await archive('1.0.0', { id: 'terminals' })), { issue: 'reserved' });
  await rejects(offline.run({ action: 'install' }, await archive('1.0.0', { host: '>=2' })), { issue: 'incompatible' });
  await rejects(offline.run({ action: 'install' }, await archive('1.0.0', { routes: ['/:a', '/:b'] })), /takes the requests/);
  const reserved = await archive('1.0.0', { id: 'pairing', capabilities: ['pairing.request'] });
  await rejects(offline.run({ action: 'install' }, reserved), /reserved capability/);
  expect((await offline.run({ action: 'list' })).plugins).toEqual([]);
});

test('incompatible updates leave the serving release intact and failed activation rolls back', async () => {
  const base = tempDir('pkg-install-');
  const first = await archive('1.0.0');
  await manager(base).run({ action: 'install' }, first);
  const { hub, packages, read, warnings, close } = await live(base);
  try {
    expect(warnings).toEqual([]);
    expect(await read()).toEqual({ version: '1.0.0', setting: true });
    const before = hub.plugins.document();
    await rejects(packages.run({ action: 'install' }, first), { issue: 'exists' });
    for (const candidate of [
      first,
      await archive('0.9.9'),
      await archive('2.0.0', { host: '<1' }),
      await archive('1.1.0', { routes: ['/', '/'] }),
      await archive('1.1.0', { code: 'export const invalid = 42;' }),
      await archive('1.1.0', { code: 'export {activate} from "./missing.mjs";' }),
    ])
      await rejects(packages.run({ action: 'update' }, candidate));
    expect(hub.plugins.document()).toEqual(before);
    const fail = await archive('1.1.0', { code: 'export function activate() { throw Error("broken"); }' });
    await rejects(packages.run({ action: 'update' }, fail), { issue: 'activation' });
    expect(await read()).toEqual({ version: '1.0.0', setting: true });
    expect(installationStore(base).read('sample')?.digest).toBe(digest(first));
    expect(installationStore(base).pending()).toEqual([]);
  } finally {
    await close();
  }
});

test('a new build upgrades its defaults, keeps replacements and respects deliberate uninstalls', async () => {
  const base = tempDir('pkg-defaults-');
  const build = async (version: string, check = checkModule) => {
    const archives = await Promise.all(
      ['follow', 'custom', 'removed'].map(async (id) => ({ id, bytes: await archive(version, { id }), defaultInstall: true })),
    );
    return new PluginPackages(base, [], check, async () => archives);
  };
  const first = await build('1.0.0');
  expect((await first.run({ action: 'list' })).plugins).toHaveLength(3);
  const unsigned = await archive('1.2.0', { id: 'follow', key: null });
  const untrusted = new PluginPackages(base, [], checkModule, async () => [{ id: 'follow', bytes: unsigned, defaultInstall: true }]);
  expect((await untrusted.run({ action: 'list' })).plugins.find((p) => p.id === 'follow')).toMatchObject({
    version: '1.0.0',
    signer: digest(publicBytes(publisher)),
  });
  await first.run({ action: 'update' }, await archive('1.2.0', { id: 'custom' }));
  await first.run({ action: 'uninstall', id: 'removed' });
  const next = await build('1.3.0', (side, code, manifest) => {
    if (manifest.version !== '1.3.0') throw new PackageFailure('incompatible', 'unsupported API in ' + manifest.id);
    checkModule(side, code, manifest);
  });
  const result = await next.run({ action: 'list' });
  expect(result.warnings).toEqual(['Error: unsupported API in custom']);
  expect(result.plugins.map(({ id, version }) => [id, version])).toEqual([
    ['custom', '1.2.0'],
    ['follow', '1.3.0'],
  ]);
});

test('cleanup keeps absent plugin settings in shared sections and machine overrides, but still removes typos', async () => {
  const base = tempDir('pkg-settings-');
  const path = join(base, 'settings.json');
  const saved = {
    'plugins.vscode.enabled': false,
    'ai.commit.language': 'zh-CN',
    'purpose.ai.commit': 'custom',
    'purpose.chat.codex': 'local',
    'usage.providers.codex': false,
    'monitor.refreshSeconds': 5,
    'codeServer.path': '/opt/code-server',
    '[machine:box]': { 'codeServer.path': '/bin/code-server', 'chat.maxLive': 3 },
  };
  writeFileSync(
    path,
    JSON.stringify({
      ...saved,
      'purpose.ai.comit': 'typo',
      '[machine:box]': { ...saved['[machine:box]'], 'chat.maxLve': 2 },
    }),
    { mode: 0o600 },
  );
  const { settings, hub, close } = await live(base);
  try {
    const { problems, values } = settings.state('backend');
    expect(problems.map((p) => p.key).sort()).toEqual(['chat.maxLve', 'purpose.ai.comit']);
    expect(values['plugins.vscode.enabled']).toBeUndefined();
    expect(() => settings.set('codeServer.path', 'box', '/new')).toThrow(/unknown setting/);
    expect(settings.removeUnknown(problems.flatMap((p) => (p.code === 'unknown' ? [p.token] : [])))).toBe(2);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(saved);

    await hub.plugins.change({ add: [builtins().find((p) => p.manifest.id === 'vscode')!] });
    expect(settings.bool('plugins.vscode.enabled')).toBe(false);
    expect(settings.string('codeServer.path')).toBe('/opt/code-server');
    expect(settings.string('codeServer.path', 'box')).toBe('/bin/code-server');
    expect(settings.state().problems).toEqual([]);
  } finally {
    await close();
  }
});

test('one stale or required member blocks the whole removal and a reload defers the reviewed set together', async () => {
  const base = tempDir('pkg-batch-remove-');
  const store = installationStore(base);
  const broken = digest(await archive('1.0.0', { id: 'broken' }));
  store.install([{ id: 'broken', record: { id: 'broken', version: '1.0.0', digest: broken, archive: new Uint8Array([0]) } }]);
  const { hub, packages, close } = await live(base);
  expect(packages.installed()[0]).toMatchObject({ id: 'broken', state: 'unavailable' });
  try {
    const provider = await archive('1.0.0', { id: 'provider', reload: true });
    const client = await archive('1.0.0', { dependencies: { provider: '*' } });
    const other = await archive('1.0.0', { id: 'other' });
    for (const zip of [provider, client, other]) await packages.run({ action: 'install' }, zip);
    const replacement = await archive('2.0.0', { id: 'provider', reload: true });
    await packages.run({ action: 'update' }, replacement);
    const { hubId, bootId, catalogRevision } = hub.plugins.document();
    const remove = (also: unknown[]) =>
      hub.fetch(
        new Request(TEST_ORIGIN + packageRoutes.workspace, {
          method: 'POST',
          headers: {
            Host: TEST_HOST,
            'X-Plugin-Review': JSON.stringify({
              hubId,
              bootId,
              catalogRevision,
              action: 'uninstall',
              id: 'other',
              previous: digest(other),
              pending: null,
              digest: null,
              also,
            }),
          },
        }),
        testPeer({ desktop: true }),
      );
    const p = { id: 'provider', previous: digest(provider), pending: digest(replacement) };
    const c = { id: 'sample', previous: digest(client), pending: null };
    expect(await (await remove([p])).json()).toMatchObject({ error: 'dependency', problem: { consumer: 'sample' } });
    for (const invalid of [
      [p, c, c],
      [{ ...p, pending: null }, c],
      [p, { ...c, previous: digest(other) }],
      [p, c, { id: 'missing', previous: null, pending: null }],
    ]) {
      expect(await (await remove(invalid)).json()).toEqual({ error: 'changed' });
    }
    expect(store.pending().map((p) => p.digest)).toEqual([digest(replacement)]);
    expect(store.list()).toHaveLength(4);
    expect(await (await remove([p, c, { id: 'broken', previous: broken, pending: null }])).json()).toEqual({ ok: true });
    expect(packages.installed().map((p) => p.pending)).toEqual(['remove', 'remove', 'remove', 'remove']);
    expect(store.list()).toHaveLength(4);
    // Another live catalog publication must not release the unavailable member.
    await packages.run({ action: 'install' }, await archive('1.0.0', { id: 'separate' }));
    await packages.run({ action: 'uninstall', id: 'separate' });
    expect(store.list().map((p) => p.id)).toEqual(['broken', 'other', 'provider', 'sample']);
    await packages.run({ action: 'restart' });
    expect(packages.installed()).toEqual([]);
    expect(store.list()).toEqual([]);
    expect(store.pending()).toEqual([]);
    expect(store.removedSettings().get('sample')).toContain('sample.enabled');
  } finally {
    await close();
  }
});

test('reload keeps the approved ZIP until the matching restart and retains explicit removals through a cold start', async () => {
  const base = tempDir('pkg-reload-');
  const first = await archive('1.0.0', { reload: true });
  const second = await archive('2.0.0', { reload: true });
  const store = installationStore(base);
  const { packages, hub, read, close, setSetting } = await live(base);
  try {
    await packages.run({ action: 'install' }, first);
    await setSetting('sample.enabled', false);
    const before = restartRequest(hub.plugins.document());
    const status = await packages.run({ action: 'update' }, second);
    expect(status.plugins[0]).toMatchObject({ version: '1.0.0', pending: 'replace', nextVersion: '2.0.0' });
    expect(hub.plugins.restart(before)).toEqual({ error: 'plugins_changed' });
    expect(store.read('sample')?.digest).toBe(digest(first));
    expect(await read()).toEqual({ version: '1.0.0', setting: false });
    expect(hub.plugins.restart(restartRequest(hub.plugins.document()))).toHaveProperty('restart');
    await hub.plugins.idle();
    expect(store.read('sample')?.digest).toBe(digest(second));
    expect(await read()).toEqual({ version: '2.0.0', setting: false });
    const remove = await packages.run({ action: 'uninstall', id: 'sample' });
    expect(remove.plugins[0]).toMatchObject({ pending: 'remove' });
    expect(await read()).toMatchObject({ version: '2.0.0' });
  } finally {
    await close();
  }
  const cold = await live(base);
  try {
    expect(cold.warnings).toEqual([]);
    expect(await cold.read()).toMatchObject({ error: 'not_found' });
    expect(store.list()).toEqual([]);
    expect(cold.settings.state().problems).toEqual([]);
    expect(cold.settings.lookup('sample.enabled')).toBeUndefined();
  } finally {
    await cold.close();
  }
  const reopened = await live(base);
  try {
    expect(reopened.settings.state().problems).toEqual([]);
    await reopened.packages.run({ action: 'install' }, first);
    expect(await reopened.read()).toEqual({ version: '1.0.0', setting: false });
  } finally {
    await reopened.close();
  }
});

test('an implementation linked in this build cannot be shadowed or uninstalled via an earlier ZIP', async () => {
  const base = tempDir('pkg-linked-');
  const bytes = await archive('1.0.0', { id: 'ai' });
  installationStore(base).install([{ id: 'ai', record: { id: 'ai', version: '1.0.0', archive: bytes, digest: digest(bytes) } }]);
  const packages = manager(base);
  expect(await packages.run({ action: 'list' })).toMatchObject({ plugins: [] });
  await rejects(packages.run({ action: 'install' }, bytes), { issue: 'reserved' });
  await rejects(packages.run({ action: 'uninstall', id: 'ai' }), { issue: 'reserved' });
});

test('startup isolates a damaged approved ZIP and leaves it removable', async () => {
  const base = tempDir('pkg-damaged-');
  const store = installationStore(base);
  const first = await archive('1.0.0');
  await manager(base).run({ action: 'install' }, first);
  store.install([{ id: 'broken', record: { id: 'broken', version: '1.0.0', digest: digest(first), archive: new Uint8Array([0]) } }]);
  const { close, read, warnings, packages } = await live(base);
  try {
    expect(warnings.map(String).join()).toContain('damaged installed plugin');
    expect(await read()).toMatchObject({ version: '1.0.0' });
    const replacement = await archive('1.1.0', { id: 'broken', code: 'export function activate() { throw Error("broken"); }' });
    await rejects(packages.run({ action: 'update' }, replacement), { issue: 'activation' });
    expect(store.read('broken')?.version).toBe('1.0.0');
    expect(store.pending()).toEqual([]);
    const state = await packages.run({ action: 'uninstall', id: 'broken' });
    expect(state.plugins.map((p) => p.id)).toEqual(['sample']);
  } finally {
    await close();
  }
});

extended('pack bundles imports in a standalone tree without running the package or shipping source', async () => {
  const root = tempDir('pkg-build-');
  initPlugin(root, 'example');
  const file = join(root, 'hub/index.ts');
  writeFileSync(join(root, 'hub/value.ts'), 'export const hello: string = "value";');
  writeFileSync(file, 'import {hello} from "./value";throw Error(hello);' + readFileSync(file, 'utf8'));
  const first = await packPlugin(root);
  const pack = await readPackage(first.bytes, checkModule);
  expect(Object.values(pack.manifest.entrypoints)).toEqual(['dist/hub.mjs', 'dist/extension.mjs', 'dist/ui.mjs', 'dist/machine.mjs']);
  expect(digest((await packPlugin(root)).bytes)).toBe(pack.digest);
  expect(() => initPlugin(root, 'example')).toThrow('not empty');
  const fileName = join(tempDir('pkg-keys-'), 'key.pem');
  const key = generateSigningKey(fileName);
  if (process.platform !== 'win32') expect(statSync(fileName).mode & 0o777).toBe(0o600);
  expect(() => generateSigningKey(fileName)).toThrow();
  const signed = await packPlugin(root, await openSigningKey(fileName));
  expect((await readPackage(signed.bytes, checkModule)).signer).toBe(key.signer);
  expect(signed.bytes).toEqual((await packPlugin(root, await openSigningKey(fileName))).bytes);
});

extended('a workbench package cannot require unavailable libraries or private host modules', async () => {
  const dir = tempDir('pkg-sdk-');
  const file = join(dir, 'manifest.json');
  const manifest = {
    id: 'example',
    api: 'workbench',
    version: '1.0.0',
    engines: { host: '^1' },
    entrypoints: { ui: 'entry.ts' },
    ui: 'startup',
  };
  writeFileSync(file, JSON.stringify(manifest));
  const entry = join(dir, 'entry.ts');
  writeFileSync(entry, "import * as bad from '@host/owned/private';export const plugin={id:'example',bad};");
  await expect(packPlugin(dir)).rejects.toThrow('unknown workbench export');
  writeFileSync(file, JSON.stringify({ ...manifest, libraries: ['unpublished'] }));
  writeFileSync(entry, "export const plugin={id:'example'};");
  await expect(packPlugin(dir)).rejects.toThrow('unknown workbench library');
});

extended('a service entry at the plugin root cannot embed assets from a sibling directory', async () => {
  const parent = tempDir('pkg-assets-');
  const dir = join(parent, 'example');
  const manifest = {
    id: 'example',
    api: 'workbench',
    version: '1.0.0',
    engines: { host: '^1' },
    entrypoints: { hub: 'entry.ts' },
    hub: {},
    service: true,
  };
  await Bun.write(join(dir, 'manifest.json'), JSON.stringify(manifest));
  writeFileSync(join(parent, 'other.bin'), 'outside');
  writeFileSync(join(dir, 'entry.ts'), "import data from '../other.bin?gzip';export const plugin={data};");
  await expect(packPlugin(dir)).rejects.toThrow('asset outside package');
});

extended('panel icons are checked at pack time and a named icon does not ship the entire collection', async () => {
  const dir = tempDir('pkg-icons-');
  const manifest = {
    id: 'sample',
    api: 'workbench',
    version: '1.0.0',
    engines: { host: '^1' },
    entrypoints: { ui: 'panel.mjs' },
    panel: 'Telescope',
  };
  const file = join(dir, 'manifest.json');
  const entry = join(dir, 'panel.mjs');
  writeFileSync(file, JSON.stringify(manifest));
  writeFileSync(entry, "import {TerminalSquare} from 'lucide-react'; export const loadPanel = async () => TerminalSquare;");
  const one = await packPlugin(dir);
  expect(one.manifest.imports).not.toContain('lucide-react');
  writeFileSync(entry, "import {icons} from 'lucide-react'; export const loadPanel = async () => icons[location.hash.slice(1)];");
  const all = await packPlugin(dir);
  expect(one.bytes.length).toBeLessThan(all.bytes.length);
  writeFileSync(file, JSON.stringify({ ...manifest, panel: 'NonexistentPanelIcon' }));
  await expect(packPlugin(dir)).rejects.toThrow('NonexistentPanelIcon');
});

extended('packPlugin splits manifestImports for lazy plugins and embeds panel metadata for zero-fetch panel stubs', async () => {
  const panelDir = tempDir('pkg-panel-meta-');
  writeFileSync(
    join(panelDir, 'manifest.json'),
    JSON.stringify({
      id: 'samplepanel',
      api: 'workbench',
      version: '1.0.0',
      engines: { host: '^1' },
      entrypoints: { ui: 'ui/package.ts' },
      panel: 'Sigma',
    }),
  );
  write(join(panelDir, 'ui/package.ts'), "export const loadPanel = () => import('./index').then((m) => m.default);\n", {
    private: true,
    lock: false,
  });
  write(
    join(panelDir, 'ui/index.tsx'),
    "import { Chart } from '@workspace/ui/Chart'; export default function Panel() { return Chart; }\n",
    { private: true, lock: false },
  );
  write(
    join(panelDir, 'ui/i18n/en.ts'),
    "export const en = { 'samplepanel.title': 'Sample Panel', 'samplepanel.description': 'Inspect sample data.', 'command.view.panel.samplepanel': 'Show Sample Panel' };\n",
    { private: true, lock: false },
  );
  write(
    join(panelDir, 'ui/i18n/zh-CN.ts'),
    "export const zhCN = { 'samplepanel.title': '示例面板', 'samplepanel.description': '检查示例数据。', 'command.view.panel.samplepanel': '显示示例面板' };\n",
    { private: true, lock: false },
  );
  const packedPanel = await packPlugin(panelDir);
  expect(packedPanel.manifest.manifestImports).toEqual([]);
  expect(packedPanel.manifest.imports).toContain('@workspace/ui/Chart');
  expect(packedPanel.manifest.panelIcon).toMatchObject({ name: 'sigma', size: 24 });
  expect(packedPanel.manifest.title).toEqual({ en: 'Sample Panel', 'zh-CN': '示例面板' });
  expect(packedPanel.manifest.description).toEqual({ en: 'Inspect sample data.', 'zh-CN': '检查示例数据。' });
  expect(packedPanel.manifest.panelLabel).toEqual({ en: 'Show Sample Panel', 'zh-CN': '显示示例面板' });

  const lazyDir = tempDir('pkg-lazy-imports-');
  writeFileSync(
    join(lazyDir, 'manifest.json'),
    JSON.stringify({
      id: 'samplelazy',
      api: 'workbench',
      version: '1.0.0',
      engines: { host: '^1' },
      entrypoints: { ui: 'ui/package.ts' },
      ui: 'lazy',
    }),
  );
  write(
    join(lazyDir, 'ui/package.ts'),
    "export { manifest } from './manifest'; export const loadPlugin = () => import('./index').then((m) => m.plugin);\n",
    { private: true, lock: false },
  );
  write(
    join(lazyDir, 'ui/manifest.ts'),
    "import { Activity } from 'lucide-react'; import { actions } from '@host/workspace'; export const manifest = { id: 'samplelazy', icon: Activity, commands: { 'samplelazy.open': { enabled: () => !!actions } } };\n",
    { private: true, lock: false },
  );
  write(
    join(lazyDir, 'ui/index.ts'),
    "import { Chart } from '@workspace/ui/Chart'; import { manifest } from './manifest'; export const plugin = { ...manifest, Chart };\n",
    { private: true, lock: false },
  );
  const packedLazy = await packPlugin(lazyDir);
  expect(packedLazy.manifest.manifestImports).toEqual(['@host/icons', '@host/workspace']);
  expect(packedLazy.manifest.imports).toEqual(expect.arrayContaining(['@host/icons', '@host/workspace', '@workspace/ui/Chart']));
  expect(() =>
    checkModule('ui', 'export const manifest={};export const loadPlugin=async()=>({});', {
      ...packedLazy.manifest,
      manifestImports: ['@host/owned/private'],
    }),
  ).toThrow('unknown workbench export');

  // TSX manifest files map dev JSX transform (react/jsx-dev-runtime) to production react/jsx-runtime.
  const jsxDir = tempDir('pkg-lazy-jsx-');
  writeFileSync(
    join(jsxDir, 'manifest.json'),
    JSON.stringify({
      id: 'samplejsx',
      api: 'workbench',
      version: '1.0.0',
      engines: { host: '^1' },
      entrypoints: { ui: 'ui/package.ts' },
      ui: 'lazy',
    }),
  );
  write(
    join(jsxDir, 'ui/package.ts'),
    "export { manifest } from './manifest'; export const loadPlugin = () => import('./index').then((m) => m.plugin);\n",
    { private: true, lock: false },
  );
  write(join(jsxDir, 'ui/manifest.tsx'), "export const manifest = { id: 'samplejsx', badge: () => <span>ok</span> };\n", {
    private: true,
    lock: false,
  });
  write(join(jsxDir, 'ui/index.ts'), "import { manifest } from './manifest'; export const plugin = { ...manifest };\n", {
    private: true,
    lock: false,
  });
  const packedJsx = await packPlugin(jsxDir);
  expect(packedJsx.manifest.manifestImports).toContain('react/jsx-runtime');
});

extended('a build-only installation choice cannot change a signed release or its imported manifest', async () => {
  const dir = tempDir('pkg-policy-');
  const path = join(dir, 'manifest.json');
  const source = {
    id: 'example',
    api: 'workbench',
    version: '1.0.0',
    engines: { host: '^1' },
    entrypoints: { ui: 'entry.ts' },
    ui: 'startup',
  };
  writeFileSync(join(dir, 'entry.ts'), "import {manifest} from './manifest.gen.ts';export const plugin=manifest;");
  writeFileSync(path, JSON.stringify(source));
  const first = await packPlugin(dir, publisher);
  writeFileSync(path, JSON.stringify({ ...source, defaultInstall: true }));
  const second = await packPlugin(dir, publisher);
  expect(second.manifest).not.toHaveProperty('defaultInstall');
  expect(second.bytes).toEqual(first.bytes);
});

test('Extension Host gives each id persistent SQLite state and disposable cache space', async () => {
  const base = tempDir('pkg-state-');
  const { packages, request, close } = await live(base);
  const code = `export function activate(ctx){
    const value=(ctx.state.get('runs')??0)+1;
    ctx.state.set('runs',value);
    ctx.http.api.get('/',c=>c.json({value,cachePath:ctx.cachePath,storagePath:ctx.storagePath}));
  }`;
  const get = async (id: string) =>
    (await request('GET', '/api/p/' + id)).json() as Promise<{ value: number; cachePath: string; storagePath: string }>;
  try {
    for (const id of ['sample', 'example']) {
      await packages.run({ action: 'install' }, await archive('1.0.0', { id, code }));
      expect(await get(id)).toMatchObject({ value: 1 });
    }
    const original = await get('sample');
    expect(original.cachePath).not.toBe((await get('example')).cachePath);
    const paths = pluginPaths(base, 'sample')!;
    expect(existsSync(paths.database)).toBe(true);
    writeFileSync(join(paths.storagePath, 'large'), 'data');
    writeFileSync(join(paths.cachePath, 'computed'), 'cache');
    await packages.run({ action: 'update' }, await archive('1.1.0', { code }));
    expect(await get('sample')).toEqual({ ...original, value: 2 });
    await packages.run({ action: 'uninstall', id: 'sample' });
    expect(existsSync(paths.cachePath)).toBe(false);
    expect(readFileSync(join(paths.storagePath, 'large'), 'utf8')).toBe('data');
    await packages.run({ action: 'install' }, await archive('1.1.0', { code }));
    expect(await get('sample')).toEqual({ ...original, value: 3 });
  } finally {
    await close();
  }
});

extended('the local manager rejects an incorrect credential before touching the catalog', async () => {
  const base = tempDir('pkg-cli-');
  const dir = removeAtEnd(runDir(base));
  const key = join(dir, 'pkg.key');
  const packages = manager(base);
  const close = await servePackages(base, packages);
  try {
    const secret = readFileSync(key);
    if (process.platform !== 'win32') {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(join(dir, 'pkg.sock')).mode & 0o777).toBe(0o600);
      expect(statSync(key).mode & 0o777).toBe(0o600);
    }
    const zip = await archive('1.0.0');
    write(key, '0'.repeat(64));
    await expect(requestPackages(base, { action: 'install' }, zip)).rejects.toThrow();
    write(key, secret);
    expect((await requestPackages(base, { action: 'list' })).plugins).toEqual([]);
    const installed = await requestPackages(base, { action: 'install' }, zip);
    expect(installed.plugins[0]).toMatchObject({ id: 'sample', version: '1.0.0' });
  } finally {
    await close();
  }
  expect(existsSync(key)).toBe(false);
});
test('batch planning reports a default-off provider regardless of which ZIP was selected first', async () => {
  const packages = manager(tempDir('pkg-disabled-'));
  const dir = tempDir('pkg-disabled-src-');
  const provider = await archive('1.0.0', { id: 'provider', defaultOff: true });
  const client = await archive('1.0.0', { dependencies: { provider: '*' } });
  writeFileSync(join(dir, 'provider.zip'), provider);
  writeFileSync(join(dir, 'sample.zip'), client);
  const [folder] = await packages.sources({ action: 'addSource', directory: dir });
  for (const [first, second] of [
    [client, provider],
    [provider, client],
  ] as const) {
    const { id, version, digest: sha, dependencies } = await packages.inspect(first);
    const plan = await packages.plan({ id, version, digest: sha, dependencies }, [{ source: folder!.id, digest: digest(second) }]);
    expect(plan.disabled).toEqual(['provider']);
  }
});

test('a marketplace selection pins every requested ZIP, resolves shared dependencies once and rolls back together', async () => {
  const base = tempDir('pkg-market-');
  const dir = tempDir('pkg-offers-');
  const primary = await archive('1.0.0', { dependencies: { provider: '^1' } });
  const other = await archive('1.0.0', { id: 'second', key: null, dependencies: { provider: '*' } });
  const provider = await archive('1.0.0', { id: 'provider', dependencies: { transitive: '^2' } });
  const files = {
    sample: primary,
    second: other,
    provider,
    newer: await archive('1.1.0', { id: 'provider' }),
    transitive: await archive('2.0.0', { id: 'transitive' }),
  };
  for (const [id, bytes] of Object.entries(files)) writeFileSync(join(dir, id + '.zip'), bytes);
  const { packages, close } = await live(base);
  try {
    const [folder] = await packages.sources({ action: 'addSource', directory: dir });
    const source = folder!.id;
    const spec = await packages.inspect(primary);
    const pick = (zip: Buffer) => ({ source, digest: digest(zip) });
    const also = [pick(other), pick(provider)];
    const root = { action: 'install', id: spec.id, ...pick(primary) } as const;
    const plan = await packages.plan(spec, also);
    expect(plan.add.map((p) => [p.id, p.version])).toEqual([
      ['second', '1.0.0'],
      ['provider', '1.0.0'],
      ['transitive', '2.0.0'],
    ]);
    await rejects(packages.plan(spec, [...also, pick(files.newer)]), { issue: 'changed' });
    await rejects(packages.plan(spec, [pick(primary)]), { issue: 'changed' });
    const approved = { ...root, also, approval: plan.approval };
    await rejects(packages.run(approved), { issue: 'unsigned' });
    const confirm = { ...approved, unsigned: plan.approval };
    await rejects(packages.run({ ...confirm, also: [pick(other), pick(files.newer)] }), { issue: 'changed' });
    const broken = await archive('1.1.0', { id: 'second', code: 'export function activate(){throw Error("broken")}' });
    writeFileSync(join(dir, 'second.zip'), broken);
    await rejects(packages.run(confirm), { issue: 'changed' });
    const replacement = [pick(broken), pick(provider)];
    const reviewed = await packages.plan(spec, replacement);
    await rejects(packages.run({ ...root, also: replacement, approval: reviewed.approval }), { issue: 'activation' });
    expect(packages.installed()).toEqual([]);
    writeFileSync(join(dir, 'second.zip'), other);
    await packages.run(confirm);
    expect(packages.installed().map((p) => p.id)).toEqual(['provider', 'sample', 'second', 'transitive']);
    await rejects(packages.plan(await packages.inspect(await archive('1.0.0', { id: 'third' })), [pick(provider)]), { issue: 'changed' });
  } finally {
    await close();
  }
});

test('directory sources discover independently, bind every ZIP to the review and never own installed copies', async () => {
  const base = tempDir('pkg-sources-');
  const a = tempDir('pkg-one-');
  const b = tempDir('pkg-two-');
  const app = await archive('2.3.0', { id: 'sample', dependencies: { helper: '^1', format: '^1' } });
  const helper = await archive('1.0.0', { id: 'helper', dependencies: { shared: '*' } });
  const format = await archive('1.1.0', { id: 'format', dependencies: { shared: '^1' } });
  const shared = await archive('1.1.0', { id: 'shared', key: null });
  writeFileSync(join(a, 'app.zip'), app);
  writeFileSync(join(a, 'helper.zip'), helper);
  writeFileSync(join(a, 'other.zip'), await archive('2.0.0', { id: 'shared' }));
  writeFileSync(join(b, 'one.ZIP'), shared);
  writeFileSync(join(b, 'format.zip'), format);
  writeFileSync(join(b, 'broken.zip'), await archive('2.1.0', { damage: 'signature' }));
  const offline = manager(base);
  await offline.run({ action: 'addSource', directory: a });
  await offline.run({ action: 'addSource', directory: join(a, '.') });
  expect((await offline.run({ action: 'addSource', directory: b })).plugins).toEqual([]);
  const { packages, setSetting, hub, read, close } = await live(base);
  try {
    const sources = await packages.sources({ action: 'sources' });
    expect(sources).toHaveLength(2);
    expect(sources[1]?.rejected).toEqual([{ file: 'broken.zip', issue: 'signature' }]);
    const spec = await packages.inspect(app);
    const select = { action: 'install', id: spec.id, source: await selectSource(a), digest: spec.digest } as const;
    await rejects(packages.run(select), /helper@1\.0\.0[\s\S]*shared@1\.1\.0[\s\S]*--allow-unsigned/);
    const plan = await packages.plan(spec);
    expect(plan.add.map((p) => p.id).sort()).toEqual(['format', 'helper', 'shared']);
    expect(plan.add.find((p) => p.id === 'shared')?.digest).toBe(digest(shared));
    await rejects(packages.run({ ...select, approval: plan.approval }), { issue: 'unsigned' });
    const accept = { ...select, approval: plan.approval, unsigned: plan.approval };
    writeFileSync(join(b, 'one.ZIP'), await archive('1.2.0', { id: 'shared', key: null }));
    await rejects(packages.run(accept), { issue: 'changed' });
    expect(installationStore(base).list()).toEqual([]);
    writeFileSync(join(b, 'one.ZIP'), shared);
    const result = await packages.run(accept);
    expect(result.plugins.map((p) => p.state)).toEqual(['active', 'active', 'active', 'active']);
    expect(await read()).toEqual({ version: '2.3.0', setting: true });
    expect(
      hub.plugins
        .document()
        .plugins.find((p) => p.id === 'shared')
        ?.requiredBy?.slice()
        .sort(),
    ).toEqual(['format', 'helper']);
    expect(() => setSetting('plugins.shared.enabled', false)).toThrow(/plugin required/);
    await rejects(packages.run({ action: 'uninstall', id: 'helper' }), { issue: 'dependency' });
    await rejects(packages.run({ action: 'update' }, await archive('2.0.0', { id: 'helper' })), /sample -> helper@\^1/);
    await setSetting('plugins.sample.enabled', false);
    await setSetting('plugins.helper.enabled', false);
    await rejects(packages.run({ action: 'uninstall', id: 'helper' }), { issue: 'dependency' });
    await setSetting('plugins.sample.enabled', true);
    expect(hub.plugins.document().plugins.find((p) => p.id === 'sample')?.state).toEqual({ kind: 'blocked', by: { plugin: 'helper' } });
    await setSetting('plugins.helper.enabled', true);
    const src = await packages.sources({ action: 'removeSource', source: await selectSource(a) });
    expect(src.map((s) => s.id)).toEqual([sources[1]!.id]);
    expect(existsSync(join(a, 'app.zip'))).toBe(true);
    renameSync(join(b, 'format.zip'), join(b, 'format.hidden'));
    expect((await packages.sources({ action: 'sources' }))[0]?.packages.map((p) => p.id)).toEqual(['shared']);
    expect(await read()).toMatchObject({ version: '2.3.0' });
  } finally {
    await close();
  }
});

test('a required package that cannot activate rolls back the batch including a newly active reload release', async () => {
  const base = tempDir('pkg-batch-');
  const src = tempDir('pkg-releases-');
  writeFileSync(join(src, 'support.zip'), await archive('1.0.0', { id: 'support', reload: true }));
  const failing = await archive('1.0.0', {
    id: 'failed',
    reload: true,
    dependencies: { support: '*' },
    code: 'export function activate(){throw Error("failed")}',
  });
  writeFileSync(join(src, 'failed.zip'), failing);
  const root = await archive('1.0.0', { dependencies: { failed: '*' } });
  const { packages, hub, close } = await live(base);
  try {
    await packages.sources({ action: 'addSource', directory: src });
    const { approval } = await packages.plan(await packages.inspect(root));
    await rejects(packages.run({ action: 'install', approval }, root), { issue: 'activation' });
    expect(hub.plugins.document().plugins).toEqual([]);
    expect(installationStore(base).list()).toEqual([]);
    expect(installationStore(base).pending()).toEqual([]);
    expect(installationStore(base).removed().size).toBe(0);
    await packages.run({ action: 'install' }, await archive('1.0.0', { reload: true }));
    await packages.run({ action: 'update' }, await archive('1.1.0', { reload: true }));
    const next = await archive('1.2.0', { reload: true, dependencies: { failed: '*' } });
    const retry = await packages.plan(await packages.inspect(next));
    await rejects(packages.run({ action: 'update', approval: retry.approval }, next), { issue: 'activation' });
    expect(
      installationStore(base)
        .pending()
        .map((p) => [p.id, p.version]),
    ).toEqual([['sample', '1.1.0']]);
    expect((await packages.run({ action: 'restart' })).plugins.map((p) => [p.id, p.version])).toEqual([['sample', '1.1.0']]);
  } finally {
    await close();
  }
});

test('only explicit defaults follow the application source, honoring removals and existing dependents across builds', async () => {
  const base = tempDir('pkg-default-source-');
  const source = async (version: string, withClient = false) => {
    const files = [
      { id: 'reader', defaultInstall: true, bytes: await archive(version, { id: 'reader' }) },
      { id: 'tool', defaultInstall: false, bytes: await archive('1.0.0', { id: 'tool' }) },
    ];
    if (withClient)
      files.push({ id: 'client', defaultInstall: true, bytes: await archive('1.0.0', { id: 'client', dependencies: { reader: '*' } }) });
    return new PluginPackages(base, [], checkModule, async () => files);
  };
  const manager = await source('1.0.0');
  const { sources, plugins } = await manager.run({ action: 'sources' });
  const builtin = sources![0]!;
  expect(builtin.id).toBe('builtin');
  expect(builtin.packages.map((p) => p.defaultInstall)).toEqual([true, false]);
  expect(plugins.map((p) => p.id)).toEqual(['reader']);
  await manager.run({ action: 'install', id: 'tool' });
  const readerPath = () =>
    join(
      builtin.location,
      readdirSync(builtin.location).find((p) => p.startsWith('plugin-reader-'))!,
    );
  const path = readerPath();
  writeFileSync(path, await archive('9.0.0', { id: 'reader' }));
  await manager.run({ action: 'install' }, await archive('1.0.0', { dependencies: { reader: '^1' } }));
  const replacement = await source('2.0.0');
  const warnings: unknown[] = [];
  const fixture = testHub({
    catalog: [],
    storage: { hubId: 'test', settingsPath: join(base, 'settings.json') },
    extensionHost: testExtensionHost(new Map()),
  });
  const close = running(fixture.hub);
  try {
    await fixture.hub.ready;
    await replacement.restore(fixture.hub.plugins, (err) => warnings.push(err));
    expect(warnings.map(String).join()).toContain('sample -> reader@^1');
    expect(replacement.installed().find((p) => p.id === 'reader')?.version).toBe('1.0.0');
    expect(existsSync(path)).toBe(false);
    expect((await readPackage(readFileSync(readerPath()))).manifest.version).toBe('2.0.0');
    await replacement.run({ action: 'uninstall', id: 'sample' });
    await replacement.run({ action: 'uninstall', id: 'reader' });
  } finally {
    await close();
  }
  const other = tempDir('pkg-shadow-');
  writeFileSync(join(other, 'reader.zip'), await archive('2.9.0', { id: 'reader' }));
  const updated = await source('2.0.1', true);
  await updated.sources({ action: 'addSource', directory: other });
  expect((await updated.run({ action: 'list' })).plugins.map((p) => p.id)).toEqual(['tool']);
  const review = await updated.plan((await updated.sources({ action: 'sources' }))[0]!.packages.find((p) => p.id === 'client')!);
  expect(review.add.map((p) => [p.id, p.source, p.version])).toEqual([['reader', 'builtin', '2.0.1']]);
  const approved = readFileSync(readerPath());
  writeFileSync(readerPath(), await archive('2.0.1', { id: 'reader', key: null }));
  await rejects(updated.run({ action: 'install', id: 'client', approval: review.approval }), { issue: 'changed' });
  writeFileSync(readerPath(), approved);
  await updated.run({ action: 'install', id: 'client', approval: review.approval });
  expect((await (await source('2.1.0', true)).run({ action: 'list' })).plugins.find((p) => p.id === 'reader')?.version).toBe('2.1.0');
});

test('a conflicting default cannot suppress an unrelated package or leave a dependent half installed', async () => {
  const base = tempDir('pkg-conflict-');
  const defaults = await Promise.all(
    ['reader', 'client', 'independent'].map(async (id) => ({
      id,
      defaultInstall: true,
      bytes: await archive('1.0.0', {
        id,
        routes: id === 'reader' ? ['/:a', '/:b'] : undefined,
        dependencies: id === 'client' ? { reader: '*' } : undefined,
      }),
    })),
  );
  const packages = new PluginPackages(base, [], checkModule, async () => defaults);
  const result = await packages.run({ action: 'list' });
  expect(result.plugins.map((p) => p.id)).toEqual(['independent']);
  expect(result.warnings?.join()).toContain('takes the requests');
});

test('missing, cyclic and pending dependencies are rejected before writing to the plugin store', async () => {
  const base = tempDir('pkg-graph-');
  const dir = tempDir('pkg-graph-source-');
  const { packages, close } = await live(base);
  try {
    const root = await archive('1.0.0', { dependencies: { reader: '^1' } });
    await rejects(packages.run({ action: 'install' }, root), /missing: sample -> reader/);
    await packages.sources({ action: 'addSource', directory: dir });
    writeFileSync(join(dir, 'reader.zip'), await archive('1.0.0', { id: 'reader', dependencies: { sample: '*' } }));
    await rejects(packages.run({ action: 'install' }, root), /cycle/);
    expect(installationStore(base).list()).toEqual([]);
    const provider = await archive('1.0.0', { id: 'reader', reload: true });
    await packages.run({ action: 'install' }, provider);
    await packages.run({ action: 'update' }, await archive('2.0.0', { id: 'reader', reload: true }));
    await rejects(packages.run({ action: 'install' }, root), /version/);
    await rejects(packages.run({ action: 'install' }, await archive('1.0.0', { dependencies: { reader: '^2' } })), /version/);
    await packages.run({ action: 'uninstall', id: 'reader' });
    await rejects(packages.run({ action: 'install' }, root), /pending/);
    expect(
      installationStore(base)
        .list()
        .map((p) => p.id),
    ).toEqual(['reader']);
  } finally {
    await close();
  }
});

extended('third-party plugin pack bundles signed per-platform native addons with SHA-256 verification', async () => {
  const root = tempDir('pkg-native-thirdparty-');
  initPlugin(root, 'nativeplug');
  const manifestPath = join(root, 'manifest.json');
  const rawManifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  writeFileSync(manifestPath, JSON.stringify({ ...rawManifest, native: { rust: 'native', targets: ['machine'] } }, null, 2));
  const nativeDist = join(root, 'native', 'dist');
  const darwinBin = Buffer.from('mock-darwin-arm64-addon');
  const linuxBin = Buffer.from('mock-linux-amd64-addon');
  write(join(nativeDist, 'nativeplug-darwin-arm64.node'), darwinBin, { private: true, lock: false });
  write(join(nativeDist, 'nativeplug-linux-amd64.node'), linuxBin, { private: true, lock: false });
  write(
    join(nativeDist, 'SHA256SUMS'),
    `${digest(darwinBin)}  nativeplug-darwin-arm64.node\n${digest(linuxBin)}  nativeplug-linux-amd64.node\n`,
    { private: true, lock: false },
  );

  const packed = await packPlugin(root, publisher);
  const verified = await readPackage(packed.bytes, checkModule);
  expect(verified.signer).toBe(digest(publicBytes(publisher)));
  expect(verified.manifest.native).toEqual({ rust: 'native', targets: ['machine'] });
  expect(verified.manifest.nativeArtifacts).toEqual({
    'darwin-arm64': { path: 'native/nativeplug-darwin-arm64.node', integrity: digest(darwinBin), size: darwinBin.length },
    'linux-amd64': { path: 'native/nativeplug-linux-amd64.node', integrity: digest(linuxBin), size: linuxBin.length },
  });
  expect(verified.native?.['darwin-arm64']).toEqual(darwinBin);
  expect(verified.native?.['linux-amd64']).toEqual(linuxBin);
  // Deterministic archive output across repeated packs.
  expect((await packPlugin(root, publisher)).bytes).toEqual(packed.bytes);

  // Tampering with a binary against SHA256SUMS fails packing.
  writeFileSync(join(nativeDist, 'nativeplug-linux-amd64.node'), Buffer.from('tampered'));
  await expect(packPlugin(root, publisher)).rejects.toThrow(/SHA256SUMS/);

  // External native plugin with no built addons fails loudly when requireNative is set
  // (never silently falling back to the repo's dist/native or emitting 0 nativeArtifacts).
  const emptyRoot = tempDir('pkg-native-missing-');
  initPlugin(emptyRoot, 'missingnative');
  const emptyManifestPath = join(emptyRoot, 'manifest.json');
  const emptyManifest = JSON.parse(readFileSync(emptyManifestPath, 'utf8'));
  writeFileSync(emptyManifestPath, JSON.stringify({ ...emptyManifest, native: { rust: 'native', targets: ['machine'] } }, null, 2));
  await expect(packPlugin(emptyRoot, publisher, { requireNative: true })).rejects.toThrow(/native addon directory not found/);
});

extended(
  'Extension Host extracts, loads via ctx.loadNativeAddon(), and removes hub-targeted plugin native addons on uninstall',
  async () => {
    const plat = currentNativePlatform();
    if (!plat) return;
    const searchAddonPath = join(REPO_ROOT, 'dist', 'native', pluginNativeFile('search', plat));
    if (!existsSync(searchAddonPath)) return;
    const nativeBin = readFileSync(searchAddonPath);
    const nativeHash = digest(nativeBin);
    const code = `export function activate(ctx) {
    const addon = ctx.loadNativeAddon();
    ctx.http.api.get('/', (c) => c.json({ ping: addon.ping(), abi: addon.abiVersion() }));
  }`;
    const zip = new ZipFile();
    const manifest = {
      signingKey: publicBytes(publisher).toString('base64'),
      format: 1,
      id: 'hubnative',
      version: '1.0.0',
      engines: { host: '^1' },
      hub: { host: 'extension', reload: false },
      native: { rust: 'native', targets: ['hub'] },
      entrypoints: { hub: 'dist/hub.mjs' },
      integrity: { hub: digest(Buffer.from(code)) },
      nativeArtifacts: {
        [plat]: { path: pluginNativeZipPath('hubnative', plat), integrity: nativeHash, size: nativeBin.length },
      },
      contributes: {
        routes: [{ method: 'GET', path: '/' }],
        settings: { 'hubnative.enabled': true },
      },
    };
    const raw = Buffer.from(JSON.stringify(manifest));
    zip.addBuffer(raw, 'manifest.json', { compress: false });
    zip.addBuffer(signPlugin(raw, publisher), signatureFile, { compress: false });
    zip.addBuffer(Buffer.from(code), 'dist/hub.mjs', { compress: false });
    zip.addBuffer(nativeBin, pluginNativeZipPath('hubnative', plat), { mode: 0o100755, compress: false });
    const zipPromise = buffer(zip.outputStream);
    zip.end();
    const zipBytes = await zipPromise;

    const base = tempDir('pkg-hub-native-');
    const { packages, request, close } = await live(base);
    try {
      await packages.run({ action: 'install' }, zipBytes);
      const res = (await (await request('GET', '/api/p/hubnative')).json()) as { ping: string; abi: number };
      expect(res.ping).toBe('pong');
      expect(Number.isSafeInteger(res.abi)).toBe(true);
      expect(res.abi).toBeGreaterThan(0);
      const extracted = join(pluginPaths(base, 'hubnative')!.cachePath, 'native', pluginNativeExtractedFilename('hubnative', nativeHash));
      expect(existsSync(extracted)).toBe(true);
      await packages.run({ action: 'uninstall', id: 'hubnative' });
      expect(existsSync(extracted)).toBe(false);
    } finally {
      await close();
    }
  },
);

test('installationStore.snapshot reads active, pending and removed without creating missing db and skips oversized blobs', async () => {
  const emptyBase = tempDir('pkg-snap-empty-');
  const emptyStore = installationStore(emptyBase);
  const emptySnap = emptyStore.snapshot();
  expect(emptySnap).toEqual({ active: [], pending: [], removed: new Set() });
  expect(existsSync(join(hostDir(emptyBase), 'plugins.db'))).toBe(false);

  const base = tempDir('pkg-snap-full-');
  const store = installationStore(base);
  const a1 = await archive('1.0.0', { id: 'alpha' });
  const a2 = await archive('2.0.0', { id: 'alpha' });
  const b1 = await archive('1.0.0', { id: 'beta' });
  const c1 = await archive('1.0.0', { id: 'gamma' });
  store.install([
    { id: 'alpha', record: { id: 'alpha', version: '1.0.0', digest: digest(a1), archive: a1, source: 'builtin' } },
    { id: 'beta', record: { id: 'beta', version: '1.0.0', digest: digest(b1), archive: b1, source: 'builtin' } },
    { id: 'gamma', record: { id: 'gamma', version: '1.0.0', digest: digest(c1), archive: c1, source: 'builtin' } },
  ]);
  // Uninstall gamma to populate `removed`, stage replacement for alpha and pending removal for beta.
  store.install([{ id: 'gamma' }]);
  store.stage([
    { id: 'alpha', record: { id: 'alpha', version: '2.0.0', digest: digest(a2), archive: a2, source: 'builtin' } },
    { id: 'beta' },
  ]);

  const snap = store.snapshot();
  expect(snap.active.map((r) => [r.id, r.version, r.digest, Buffer.from(r.archive!).equals(r.id === 'alpha' ? a1 : b1)])).toEqual([
    ['alpha', '1.0.0', digest(a1), true],
    ['beta', '1.0.0', digest(b1), true],
  ]);
  expect(snap.pending.map((r) => [r.id, r.version, r.digest, r.archive !== null])).toEqual([
    ['alpha', '2.0.0', digest(a2), true],
    ['beta', null, null, false],
  ]);
  expect([...snap.removed]).toEqual(['gamma']);
});

test('startup reuses verified bundled distributions once per digest and rejects tampered plugins.db rows', async () => {
  const base = tempDir('pkg-verify-reuse-');
  const alpha = await archive('1.0.0', { id: 'alpha' });
  const beta = await archive('1.0.0', { id: 'beta' });
  const bundled = async () => [
    { id: 'alpha', bytes: alpha, defaultInstall: true },
    { id: 'beta', bytes: beta, defaultInstall: true },
  ];

  // First boot installs defaults into plugins.db.
  const first = new PluginPackages(base, [], checkModule, bundled);
  expect((await first.run({ action: 'list' })).plugins.map((p) => p.id)).toEqual(['alpha', 'beta']);

  // Second boot: bundled archives are already installed; checkModule must run ONCE per plugin
  // (during bundled source indexing), NOT twice (reused via verified map without re-running yauzl/Transpiler).
  const checks: string[] = [];
  const countingCheck: typeof checkModule = (side, code, manifest) => {
    checks.push(manifest.id + ':' + side);
    checkModule(side, code, manifest);
  };
  const second = new PluginPackages(base, [], countingCheck, bundled);
  const status = await second.run({ action: 'list' });
  expect(status.warnings).toBeUndefined();
  expect(status.plugins.map((p) => [p.id, p.shipped])).toEqual([
    ['alpha', true],
    ['beta', true],
  ]);
  expect(checks).toEqual(['alpha:hub', 'beta:hub']);

  // Tamper check #1: corrupt archive bytes in plugins.db while keeping the bundled digest column.
  // Startup MUST verify digest(bytes) === record.digest and reject rather than hitting verified map.
  const dbPath = join(hostDir(base), 'plugins.db');
  const db = new Database(dbPath);
  const tamperedArchive = Buffer.from(alpha);
  tamperedArchive[tamperedArchive.length - 1] ^= 0xff;
  db.run('UPDATE installed SET archive = ? WHERE id = ?', [tamperedArchive, 'alpha']);
  // Tamper check #2: keep valid archive + matching digest for beta, but alter version column in plugins.db.
  // Startup MUST NOT reuse verified hit when metadata disagrees; fallback loadInstalled must report inconsistency.
  db.run('UPDATE installed SET version = ? WHERE id = ?', ['9.9.9', 'beta']);
  db.close();

  const third = new PluginPackages(base, [], checkModule, bundled);
  const res = await third.run({ action: 'list' });
  expect(res.warnings).toBeDefined();
  expect(res.warnings!.some((w) => w.includes('damaged installed plugin: alpha'))).toBe(true);
  expect(res.warnings!.some((w) => w.includes('inconsistent installed plugin: beta'))).toBe(true);
});

function directory(base: string) {
  const root = generateKeyPairSync('ed25519').privateKey;
  const key = publicBytes(root).toString('base64');
  const chain: RootChain = [];
  let raw = Buffer.alloc(0) as Buffer;
  let sig = Buffer.alloc(64) as Buffer;
  let payload = Buffer.alloc(0) as Buffer;
  let downloads = 0;
  function delegate(release: KeyObject, revokedKeys: string[] = [], revokedDigests: string[] = []) {
    const signed = {
      type: 'plugin-root' as const,
      version: chain.length + 1,
      expires: '2099-01-01T00:00:00Z',
      keys: [key],
      threshold: 1,
      release: publicBytes(release).toString('base64'),
      revokedKeys,
      revokedDigests,
    };
    chain.push({ signed, signatures: [{ key, signature: sign(null, rootMessage(signed), root).toString('base64') }] });
  }
  delegate(publisher);
  const anchor = chain.slice();
  const url = 'https://github.com/test/project/releases/download/v1/sample.zip';
  const open = (offline = false) =>
    new PluginPackages(
      base,
      [],
      checkModule,
      undefined,
      offline,
      async (input) => {
        if (input === url) {
          downloads++;
          return new Response(payload);
        }
        if (String(input).endsWith('roots.json')) return new Response(JSON.stringify(chain));
        return new Response(String(input).endsWith('.sig') ? sig : raw);
      },
      anchor,
    );
  const publish = async (bytes: Buffer, version: number, signer = publisher, offset = 0) => {
    const { describePackage } = await import('#kernel/plugins/packages/management.ts');
    payload = bytes;
    const dist = await readPackage(bytes);
    const issued = Math.floor(Date.now() / 1000) + offset;
    raw = Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        version,
        rootVersion: chain.length,
        issued,
        expires: issued + 3600,
        plugins: [{ ...describePackage(dist), engines: dist.manifest.engines, size: bytes.length, url }],
      }),
    );
    sig = sign(null, registryMessage(raw), signer);
  };
  return {
    open,
    delegate,
    publish,
    chain,
    downloads: () => downloads,
    tamper: (bytes: Buffer) => {
      payload = bytes;
    },
  };
}

test('registry discovery pins the reviewed ZIP and persists the last trusted sequence across cold starts', async () => {
  const base = tempDir('registry-install-');
  const d = directory(base);
  const manager = d.open();
  const list = async (hub = manager) => (await hub.sources({ action: 'sources', registry: true })).find((p) => p.kind === 'registry')!;
  const zip = await archive('1.2.0');
  await d.publish(zip, 1, generateKeyPairSync('ed25519').privateKey);
  expect((await list()).unavailable).toBe(true);
  expect(d.downloads()).toBe(0);
  await d.publish(zip, 2);
  const latest = (await list()).packages[0]!;
  expect(await list(d.open(true))).toMatchObject({ unavailable: true, packages: [{ id: 'sample' }] });
  const request = { action: 'install', source: 'registry', id: latest.id, digest: latest.digest } as const;
  const changed = await archive('1.3.0');
  d.tamper(changed);
  await rejects(manager.run(request), { issue: 'changed' });
  expect(installationStore(base).read('sample')).toBeUndefined();
  d.tamper(zip);
  expect((await manager.run(request)).plugins[0]).toMatchObject({ source: 'registry', digest: latest.digest });
  const update = { action: 'update', id: 'sample', source: 'registry' } as const;
  for (const version of [1, 2]) {
    await d.publish(changed, version);
    await rejects(d.open().run(update), { issue: 'source' });
  }
  await d.publish(changed, 3, publisher, -7200);
  await rejects(d.open().run(update), { issue: 'source' });
  await d.publish(changed, 3);
  await rejects(manager.run({ ...update, digest: latest.digest }), { issue: 'changed' });
  expect(installationStore(base).read('sample')?.digest).toBe(latest.digest);
  await manager.run(update);
  expect(installationStore(base).read('sample')?.digest).toBe(digest(changed));
});

test('a key rotation preserves installed code and authorizes updates only through a verified source', async () => {
  const base = tempDir('registry-rotate-');
  const d = directory(base);
  const old = await archive('1.0.0');
  await d.publish(old, 40);
  const p = d.open();
  await p.run({ action: 'install', source: 'registry', id: 'sample' });
  const next = generateKeyPairSync('ed25519').privateKey;
  d.delegate(next);
  const newer = await archive('1.1.0', { key: next });
  await d.publish(newer, 1, next);
  const status = await p.sources({ action: 'sources', registry: true });
  expect(status[0]!.packages[0]!.blocked).toBeUndefined();
  await rejects(p.run({ action: 'update' }, newer), { issue: 'signer_changed' });
  await rejects(p.run({ action: 'update' }, await archive('1.2.0')), { issue: 'signer_changed' });
  const h = await live(base, false, d.open());
  try {
    expect(await h.read()).toMatchObject({ version: '1.0.0' });
    await h.packages.run({ action: 'update', source: 'registry', id: 'sample' });
    expect(await h.read()).toMatchObject({ version: '1.1.0' });
  } finally {
    await h.close();
  }
});

test('a newer offline build rotates its signed defaults and an older build cannot restore the retired key', async () => {
  const base = tempDir('registry-build-');
  const d = directory(base);
  const old = d.chain.slice();
  const open = (anchor: RootChain, key: KeyObject, version: string) =>
    new PluginPackages(
      base,
      [],
      checkModule,
      async () => [{ id: 'sample', bytes: await archive(version, { key }), defaultInstall: true }],
      true,
      undefined,
      anchor,
    );
  const list = async (hub: PluginPackages) => (await hub.run({ action: 'list' })).plugins[0];
  expect(await list(open(old, publisher, '1.0.0'))).toMatchObject({ version: '1.0.0', shipped: true });
  const next = generateKeyPairSync('ed25519').privateKey;
  d.delegate(next);
  expect(await list(open(d.chain, next, '1.1.0'))).toMatchObject({ version: '1.1.0', shipped: true, signer: digest(publicBytes(next)) });
  expect(await list(open(old, publisher, '1.2.0'))).toMatchObject({ version: '1.1.0', signer: digest(publicBytes(next)) });
});

test('a revoked pending ZIP cannot replace its healthy predecessor on restart', async () => {
  const base = tempDir('registry-pending-');
  const d = directory(base);
  const h = await live(base, false, d.open());
  try {
    const old = await archive('1.0.0', { reload: true });
    const staged = await archive('1.1.0', { reload: true });
    await h.packages.run({ action: 'install' }, old);
    await h.packages.run({ action: 'update' }, staged);
    expect(installationStore(base).pending()).toHaveLength(1);
    d.delegate(publisher, [], [digest(staged)]);
    await h.packages.sources({ action: 'sources', registry: true });
    expect(installationStore(base).pending()).toHaveLength(0);
    await h.packages.run({ action: 'restart' });
    expect(await h.read()).toMatchObject({ version: '1.0.0' });
    await rejects(h.packages.inspect(staged), { issue: 'revoked' });
  } finally {
    await h.close();
  }
});

test('a root revocation withdraws live and pending code even if the index is unavailable and prevents offline reuse', async () => {
  const base = tempDir('registry-revoke-');
  const d = directory(base);
  const h = await live(base, false, d.open());
  const old = await archive('1.0.0', { reload: true });
  const next = generateKeyPairSync('ed25519').privateKey;
  try {
    await h.packages.run({ action: 'install' }, old);
    await h.setSetting('sample.enabled', false);
    await h.packages.run({ action: 'update' }, await archive('1.1.0', { reload: true }));
    expect(installationStore(base).pending()).toHaveLength(1);
    d.delegate(next, [digest(publicBytes(publisher))]);
    expect((await h.packages.sources({ action: 'sources', registry: true }))[0]?.unavailable).toBe(true);
    expect(installationStore(base).pending()).toHaveLength(0);
    expect(await h.read()).toMatchObject({ error: 'not_found' });
    expect(h.packages.installed()[0]?.revoked).toBe(true);
    await rejects(h.packages.inspect(old), { issue: 'revoked' });
  } finally {
    await h.close();
  }
  const revoked = d.chain.pop()!;
  const cold = await live(base, false, d.open(true));
  try {
    expect(await cold.read()).toMatchObject({ error: 'not_found' });
    await rejects(cold.packages.run({ action: 'update' }, await archive('1.2.0')), { issue: 'revoked' });
  } finally {
    await cold.close();
  }
  await rejects(d.open().run({ action: 'update', source: 'registry', id: 'sample' }), { issue: 'source' });
  d.chain.push(revoked);
  const replacement = await archive('1.2.0', { key: next });
  await d.publish(replacement, 1, next);
  const repaired = await live(base, false, d.open());
  try {
    await repaired.packages.run({ action: 'update', source: 'registry', id: 'sample' });
    expect(await repaired.read()).toEqual({ version: '1.2.0', setting: false });
  } finally {
    await repaired.close();
  }
});

test('moving defaults online retires only application-owned ZIPs without remaining consumers', async () => {
  const base = tempDir('pkg-retire-');
  const build = (ids: string[]) =>
    new PluginPackages(base, [], checkModule, async () =>
      Promise.all(ids.map(async (id) => ({ id, defaultInstall: true, bytes: await archive('1.0.0', { id }) }))),
    );
  const first = build(['stay', 'monitor', 'basket', 'pdf']);
  await first.run({ action: 'update' }, await archive('1.1.0', { id: 'basket', dependencies: { pdf: '*' } }));
  const next = await build(['stay']).run({ action: 'list' });
  expect(next.plugins.map((p) => p.id)).toEqual(['basket', 'pdf', 'stay']);
  expect(installationStore(base).read('monitor')).toBeUndefined();
});
