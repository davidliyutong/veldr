import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Header } from 'tar';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { archiveFiles } from '#hosts/bun/payloads.ts';
import { writePayloadArchive } from './payload-archive.ts';

test('embedded payloads have fixed metadata and the Hub can read each member by name', async () => {
  const files = {
    'machine/release.json': Buffer.from('{"version":"dev"}'),
    'encoder/test.gz': Buffer.alloc(513, 0x81),
    'ext/example.vsix': Buffer.from('extension'),
  };
  const build = (entries: Record<string, Buffer>) => readFileSync(writePayloadArchive(tempDir('payload-build-'), entries));
  const tar = build(files);
  expect(build(Object.fromEntries(Object.entries(files).reverse()))).toEqual(tar);
  const reader = archiveFiles(new Bun.Archive(tar));
  let offset = 0;
  for (const path of Object.keys(files).sort() as (keyof typeof files)[]) {
    const header = new Header(tar, offset);
    expect(header.path).toBe(path);
    expect(header.mtime?.getTime()).toBe(0);
    expect(header.cksumValid).toBe(true);
    expect(Buffer.from((await reader.get(path))!)).toEqual(files[path]);
    offset += 512 * (1 + Math.ceil(files[path].length / 512));
  }
});
