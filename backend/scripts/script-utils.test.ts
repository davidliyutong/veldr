import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from '../shared/testdata/tempdir.ts';
import { linkOrCopyAtomic, sha256Hex, withAtomicTempFile, writeFileAtomic } from './script-utils.ts';

describe('script-utils', () => {
  test('sha256Hex hashes UTF-8 text and bytes deterministically', () => {
    const expected = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
    expect(sha256Hex('abc')).toBe(expected);
    expect(sha256Hex(Buffer.from('abc'))).toBe(expected);
  });

  test('writeFileAtomic creates parent dirs, replaces atomically, sets mode, and leaves no temp files', () => {
    const dir = tempDir('script-utils-write-');
    const target = join(dir, 'nested', 'out.bin');
    writeFileAtomic(target, Buffer.from('v1'), 0o755);
    expect(readFileSync(target, 'utf8')).toBe('v1');
    if (process.platform !== 'win32') {
      expect(statSync(target).mode & 0o777).toBe(0o755);
    }

    writeFileAtomic(target, 'v2', 0o644);
    expect(readFileSync(target, 'utf8')).toBe('v2');
    if (process.platform !== 'win32') {
      expect(statSync(target).mode & 0o777).toBe(0o644);
    }
    expect(readdirSync(join(dir, 'nested'))).toEqual(['out.bin']);
  });

  test('linkOrCopyAtomic stages a file atomically and leaves no temp files', () => {
    const dir = tempDir('script-utils-link-');
    const src = join(dir, 'source.dat');
    const dest = join(dir, 'sub', 'staged.dat');
    writeFileSync(src, 'payload');

    linkOrCopyAtomic(src, dest);
    expect(readFileSync(dest, 'utf8')).toBe('payload');
    expect(readdirSync(join(dir, 'sub'))).toEqual(['staged.dat']);
  });

  test('withAtomicTempFile publishes on success and preserves existing target on failure', async () => {
    const dir = tempDir('script-utils-with-');
    const target = join(dir, 'cache.bin');
    writeFileSync(target, 'original');

    await expect(
      withAtomicTempFile(target, async (tmp) => {
        writeFileSync(tmp, 'partial');
        throw new Error('aborted write');
      }),
    ).rejects.toThrow('aborted write');
    expect(readFileSync(target, 'utf8')).toBe('original');
    expect(readdirSync(dir)).toEqual(['cache.bin']);

    const published = await withAtomicTempFile(
      target,
      async (tmp) => {
        writeFileSync(tmp, 'verified');
        return 'ok';
      },
      { mode: 0o644 },
    );
    expect(published).toBe('ok');
    expect(readFileSync(target, 'utf8')).toBe('verified');
    expect(readdirSync(dir)).toEqual(['cache.bin']);
  });
});
