// What the node installs at a fixed path of its own (veldr-holder, the QUIC
// helper, herdr-core): only a file that unpacks to the expected digest is
// renamed into place, a link at the path is replaced rather than followed,
// the staging file is the node's alone and goes after an hour.
import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { EMBEDDED_DIGESTS_NAME } from '#shared/native/index.ts';
import { carriedFile, ExecutableFile, installCarried } from './exefile.ts';
import { tempHome } from './testing.ts';

const h = tempHome();
afterAll(() => h.remove());

const exe = (text: string) => {
  const bytes = Buffer.from(`#!/bin/sh\n# ${text}\n`);
  return { bytes, gz: gzipSync(bytes), digest: createHash('sha256').update(bytes).digest('hex') };
};

describe('ExecutableFile', () => {
  test('installs what unpacks to the digest, 0700; nothing when it is there already', async () => {
    const dir = join(h.home, 'a');
    const f = new ExecutableFile(join(dir, 'tool'));
    const v1 = exe('one');
    expect(await f.digest()).toBe('');
    await f.ensure(v1);
    expect(readFileSync(f.path).equals(v1.bytes)).toBe(true);
    expect(lstatSync(f.path).mode & 0o777).toBe(0o700);
    expect(lstatSync(dir).mode & 0o777).toBe(0o700);
    expect(await f.digest(true)).toBe(v1.digest);
    const ino = lstatSync(f.path).ino;
    await f.ensure(v1);
    expect(lstatSync(f.path).ino).toBe(ino);
    // Another build: a new file renamed over the old one (a running
    // program keeps the inode it started from).
    const v2 = exe('two');
    await f.ensure(v2);
    expect(lstatSync(f.path).ino).not.toBe(ino);
    expect(await f.digest()).toBe(v2.digest);
    expect(readdirSync(dir)).toEqual(['tool']);
  });

  test('a digest it does not unpack to is refused and nothing is renamed', async () => {
    const dir = join(h.home, 'b');
    const f = new ExecutableFile(join(dir, 'tool'));
    const good = exe('good');
    await f.ensure(good);
    const bad = exe('bad');
    await expect(
      f.installGz(
        good.digest.replace(/^./, (c) => (c === '0' ? '1' : '0')),
        [bad.gz],
      ),
    ).rejects.toThrow(/does not match/);
    await expect(f.installGz('not-a-digest', [bad.gz])).rejects.toThrow(/bad digest/);
    expect(await f.digest(true)).toBe(good.digest);
    expect(readdirSync(dir)).toEqual(['tool']);
  });

  test('a link at the path is not followed: it has no digest and is replaced', async () => {
    const dir = join(h.home, 'c');
    mkdirSync(dir, { recursive: true });
    const target = join(h.home, 'c-target');
    const v = exe('linked');
    writeFileSync(target, v.bytes, { mode: 0o700 });
    symlinkSync(target, join(dir, 'tool'));
    const f = new ExecutableFile(join(dir, 'tool'));
    expect(await f.digest(true)).toBe('');
    await f.ensure(v);
    expect(lstatSync(f.path).isSymbolicLink()).toBe(false);
    expect(readFileSync(target).equals(v.bytes)).toBe(true);
  });

  test("an install that did not finish goes after an hour, another's in progress stays", async () => {
    const dir = join(h.home, 'd');
    mkdirSync(dir, { recursive: true });
    const old = join(dir, '.tool.fetch-1-old');
    const recent = join(dir, '.tool.fetch-2-recent');
    writeFileSync(old, '');
    writeFileSync(recent, '');
    const t = new Date(Date.now() - 2 * 60 * 60_000);
    utimesSync(old, t, t);
    await new ExecutableFile(join(dir, 'tool')).ensure(exe('fresh'));
    expect(existsSync(old)).toBe(false);
    expect(existsSync(recent)).toBe(true);
  });
});

describe('a helper the build carries', () => {
  test('installed and hashed again before it runs; a build without one has none', async () => {
    const path = join(h.home, 'q', 'helper');
    const v = exe('helper');
    expect(await installCarried('helper.gz', path, v)).toBe(path);
    expect(await installCarried('helper.gz', path, null)).toBeNull();
  });

  test('embedded-digests.bin makes carriedFile lazy so cache hits skip reading and gunzipping', async () => {
    const path = join(h.home, 'lazy', 'helper');
    const v = exe('lazy-helper');
    let gzReads = 0;
    const embeddedFiles = [
      {
        name: EMBEDDED_DIGESTS_NAME,
        async arrayBuffer() {
          const b = Buffer.from(JSON.stringify({ 'helper.gz': v.digest }));
          return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
        },
      },
      {
        name: 'helper.gz',
        async arrayBuffer() {
          gzReads++;
          return v.gz.buffer.slice(v.gz.byteOffset, v.gz.byteOffset + v.gz.byteLength);
        },
      },
    ];

    const carried = await carriedFile('helper.gz', { standalone: true, embeddedFiles });
    expect(carried).not.toBeNull();
    expect(carried!.digest).toBe(v.digest);
    expect(typeof carried!.gz).toBe('function');
    // Digest came from embedded-digests.bin without touching helper.gz.
    expect(gzReads).toBe(0);

    // Cold install reads and gunzips once.
    expect(await installCarried('helper.gz', path, carried)).toBe(path);
    expect(gzReads).toBe(1);
    expect(readFileSync(path).equals(v.bytes)).toBe(true);

    // Warm hit verifies disk file without reading helper.gz again.
    const carried2 = await carriedFile('helper.gz', { standalone: true, embeddedFiles });
    expect(await installCarried('helper.gz', path, carried2)).toBe(path);
    expect(gzReads).toBe(1);
    expect(await new ExecutableFile(path).ensure(carried2!)).toBe(false);
    expect(gzReads).toBe(1);
  });
});
