import { expect, test } from 'bun:test';
import { buffer } from 'node:stream/consumers';
import { ZipFile } from 'yazl';
import { digest, readPackage, MAX_MANIFEST } from './archive.ts';
import { packageManifest, sourceManifest } from './package.ts';

const source = Buffer.from('export function activate(){}');
const manifest = {
  format: 1,
  id: 'example',
  version: '1.2.3',
  engines: { host: '^1.0.0' },
  entrypoints: { hub: 'dist/hub.mjs' },
  integrity: { hub: digest(source) },
};
const json = Buffer.from(JSON.stringify(manifest));
const archive = async (entries: [string, Buffer, number?][]) => {
  const zip = new ZipFile();
  for (const [path, bytes, mode = 0o100600] of entries) zip.addBuffer(bytes, path, { mode, compress: false });
  const output = buffer(zip.outputStream);
  zip.end();
  return output;
};

/** Why the package is refused. Read before it is asserted on: Bun's
 * `expect().rejects` can sleep in the event loop past a rejection that has
 * already come when an earlier file left idle handles behind. */
const refusal = (bytes: Buffer): Promise<string> =>
  readPackage(bytes).then(
    () => '',
    (e: Error) => e.message,
  );

test('the archive has one unambiguous, bounded set of ordinary files', async () => {
  const descriptor: [string, Buffer] = ['manifest.json', json];
  const entry: [string, Buffer] = ['dist/hub.mjs', source];
  for (const invalid of [
    [descriptor],
    [descriptor, entry, entry],
    [descriptor, descriptor, entry],
    [descriptor, entry, ['dist/ui.mjs', source] as typeof entry],
    [descriptor, entry, ['postinstall', source] as typeof entry],
  ])
    await expect(readPackage(await archive(invalid))).rejects.toThrow();
  await expect(readPackage(await archive([descriptor, [...entry, 0o120777]]))).rejects.toThrow('invalid plugin ZIP entry');
  await expect(readPackage(await archive([['manifest.json', Buffer.alloc(MAX_MANIFEST + 1)], entry]))).rejects.toThrow('file size');
  const data = await archive([entry, descriptor]);
  const change = (name: string, replacement: string, all: boolean) => {
    const modified = Buffer.from(data);
    expect(name.length).toBe(replacement.length);
    modified.write(replacement, modified.indexOf(name));
    if (all) modified.write(replacement, modified.lastIndexOf(name));
    return modified;
  };
  await expect(readPackage(change('dist/hub.mjs', '../x/hub.mjs', true))).rejects.toThrow();
  await expect(readPackage(change('dist/hub.mjs', 'dist/bad.mjs', false))).rejects.toThrow('inconsistent');
  await expect(readPackage(change('activate', 'modified', false))).rejects.toThrow('damaged');
  await expect(readPackage(await archive([descriptor, [entry[0], Buffer.from('changed')]]))).rejects.toThrow('mismatched');
});

test('source and distribution disagree only about compiled paths and integrity', () => {
  const { integrity, format, ...base } = manifest;
  const project = { ...base, entrypoints: { hub: 'hub/index.ts' } };
  expect(sourceManifest.safeParse(project).success).toBe(true);
  for (const patch of [
    { id: 'con' },
    { id: 'app/misplaced' },
    { id: 'constructor' },
    { version: 'latest' },
    { engines: { host: 'broken' } },
    { entrypoints: { hub: '../../outside.ts' } },
    { entrypoints: { desktop: 'main.js' } },
    { hub: { host: 'core' } },
    { contributes: { routes: [{ method: 'GET', path: '/x/../secrets' }] } },
    { contributes: { routes: [{ method: 'GET', path: '/doc/:id', machine: true }] } },
    { contributes: { routes: [{ method: 'GET', path: '/a/:key/:key' }] } },
    { contributes: { capabilities: ['pairing.request'] } },
    { contributes: { capabilities: ['example.a', 'example.a'] } },
    { contributes: { settings: { 'other.enabled': true } } },
    { contributes: { wsEvents: [{ type: 'plugins', direction: 'out' }] } },
    { contributes: { actions: ['do'] } },
    { ui: 'startup' },
  ])
    expect(sourceManifest.safeParse({ ...project, ...patch }).success).toBe(false);
  for (const patch of [{ format: format + 1 }, { integrity: {} }, { integrity: { ...integrity, machine: digest(source) } }, project])
    expect(packageManifest.safeParse({ ...manifest, ...patch }).success).toBe(false);
});

test('native plugin archives validate per-platform binary paths, sizes, and SHA-256 digests', async () => {
  const machineCode = Buffer.from('export const actions={run(){return true;}};');
  const nativeBin = Buffer.from('mock-native-cdylib-bytes');
  const nativeManifest = {
    format: 1,
    id: 'example',
    version: '1.0.0',
    engines: { host: '^1.0.0' },
    entrypoints: { hub: 'dist/hub.mjs', machine: 'dist/machine.mjs' },
    contributes: { actions: ['run'] },
    native: { rust: 'native', targets: ['machine'] },
    integrity: { hub: digest(source), machine: digest(machineCode) },
    nativeArtifacts: {
      'linux-amd64': {
        path: 'native/example-linux-amd64.node',
        integrity: digest(nativeBin),
        size: nativeBin.length,
      },
    },
  };
  const validZip = await archive([
    ['manifest.json', Buffer.from(JSON.stringify(nativeManifest))],
    ['dist/hub.mjs', source],
    ['dist/machine.mjs', machineCode],
    ['native/example-linux-amd64.node', nativeBin, 0o100755],
  ]);
  const dist = await readPackage(validZip);
  expect(dist.native?.['linux-amd64']).toEqual(nativeBin);

  // Tampered native bytes fail SHA-256 verification.
  const tamperedZip = await archive([
    ['manifest.json', Buffer.from(JSON.stringify(nativeManifest))],
    ['dist/hub.mjs', source],
    ['dist/machine.mjs', machineCode],
    ['native/example-linux-amd64.node', Buffer.alloc(nativeBin.length, 0x42), 0o100755],
  ]);
  expect(await refusal(tamperedZip)).toContain('mismatched plugin native addon');

  // Undeclared native ZIP entry is rejected.
  const extraZip = await archive([
    ['manifest.json', Buffer.from(JSON.stringify(nativeManifest))],
    ['dist/hub.mjs', source],
    ['dist/machine.mjs', machineCode],
    ['native/example-linux-amd64.node', nativeBin, 0o100755],
    ['native/example-darwin-arm64.node', nativeBin, 0o100755],
  ]);
  expect(await refusal(extraZip)).toContain('undeclared plugin native ZIP entry');

  // Machine-only native plugin cannot declare a Windows artifact.
  expect(
    packageManifest.safeParse({
      ...nativeManifest,
      nativeArtifacts: {
        'windows-amd64': {
          path: 'native/example-windows-amd64.node',
          integrity: digest(nativeBin),
          size: nativeBin.length,
        },
      },
    }).success,
  ).toBe(false);

  // Source manifest rejects invalid native declarations.
  expect(
    sourceManifest.safeParse({
      id: 'example',
      version: '1.0.0',
      engines: { host: '^1.0.0' },
      entrypoints: { hub: 'hub/index.ts' },
      native: { rust: 'native', targets: ['machine'] },
    }).success,
  ).toBe(false);
  expect(
    sourceManifest.safeParse({
      id: 'example',
      version: '1.0.0',
      engines: { host: '^1.0.0' },
      entrypoints: { hub: 'hub/index.ts' },
      native: { rust: '../escape', targets: ['hub'] },
    }).success,
  ).toBe(false);
});
