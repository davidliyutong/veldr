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
