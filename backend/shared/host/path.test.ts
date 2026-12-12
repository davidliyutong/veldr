import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { isExecutable, isExecutableSync, lookPath, lookPathSync } from './path.ts';

const isPosix = process.platform !== 'win32';

describe('shared/host/path', () => {
  test('resolves executable files on PATH and skips non-absolute dirs, plain files, and directories', async () => {
    const root = tempDir('lookpath-');
    const first = join(root, 'first');
    const second = join(root, 'second');
    const extra = join(root, 'extra');
    mkdirSync(first);
    mkdirSync(second);
    mkdirSync(extra);

    const exe = join(second, 'tool');
    writeFileSync(exe, '#!/bin/sh\nexit 0\n');
    if (isPosix) chmodSync(exe, 0o755);

    const plain = join(first, 'plain');
    writeFileSync(plain, 'not executable\n');
    if (isPosix) chmodSync(plain, 0o644);

    // Same name as executable in first dir, but it is a directory (0755).
    const dirSameName = join(first, 'tool');
    mkdirSync(dirSameName);
    if (isPosix) chmodSync(dirSameName, 0o755);

    const extraExe = join(extra, 'extra-tool');
    writeFileSync(extraExe, '#!/bin/sh\nexit 0\n');
    if (isPosix) chmodSync(extraExe, 0o755);

    const pathStr = ['', '.', 'relative/dir', first, second].join(delimiter);

    expect(await lookPath('tool', pathStr)).toBe(exe);
    expect(lookPathSync('tool', pathStr)).toBe(exe);

    expect(await lookPath('missing', pathStr)).toBeNull();
    expect(lookPathSync('missing', pathStr)).toBeNull();

    // Rejects empty, dot, NUL, and relative slash names; accepts absolute executable path.
    for (const bad of ['', '.', '..', 'a\0b', './tool', 'sub/tool']) {
      expect(await lookPath(bad, pathStr)).toBeNull();
      expect(lookPathSync(bad, pathStr)).toBeNull();
    }
    expect(await lookPath(exe, '')).toBe(exe);
    expect(lookPathSync(exe, '')).toBe(exe);
    expect(await lookPath(dirSameName, '')).toBeNull();
    expect(lookPathSync(dirSameName, '')).toBeNull();

    // extraDirs searched after PATH, skipping non-absolute entries.
    expect(await lookPath('extra-tool', pathStr, { extraDirs: ['rel', extra] })).toBe(extraExe);
    expect(lookPathSync('extra-tool', pathStr, { extraDirs: ['rel', extra] })).toBe(extraExe);

    if (isPosix) {
      expect(await isExecutable(exe)).toBe(true);
      expect(isExecutableSync(exe)).toBe(true);
      expect(await isExecutable(plain)).toBe(false);
      expect(isExecutableSync(plain)).toBe(false);
      expect(await isExecutable(dirSameName)).toBe(false);
      expect(isExecutableSync(dirSameName)).toBe(false);
      expect(await lookPath('plain', pathStr)).toBeNull();
      expect(lookPathSync('plain', pathStr)).toBeNull();
    }
  });

  test('follows symlinks to executable files and rejects dangling symlinks', async () => {
    const root = tempDir('lookpath-link-');
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const target = join(root, 'target');
    writeFileSync(target, '#!/bin/sh\nexit 0\n');
    if (isPosix) chmodSync(target, 0o755);

    const goodLink = join(bin, 'linked');
    const badLink = join(bin, 'dangling');
    try {
      symlinkSync(target, goodLink);
      symlinkSync(join(root, 'does-not-exist'), badLink);
    } catch (e) {
      if (!isPosix && (e as NodeJS.ErrnoException).code === 'EPERM') return;
      throw e;
    }

    expect(await lookPath('linked', bin)).toBe(goodLink);
    expect(lookPathSync('linked', bin)).toBe(goodLink);
    expect(await lookPath('dangling', bin)).toBeNull();
    expect(lookPathSync('dangling', bin)).toBeNull();
  });
});
