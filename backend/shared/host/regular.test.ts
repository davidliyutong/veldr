import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { extended } from '#shared/testdata/extended.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { sha256File } from './checksum.ts';
import { NotRegular, openRegular, readHandleMax, readRegular, readRegularStream, readRegularSync } from './regular.ts';

const isPosix = process.platform !== 'win32';

async function catchErr(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
    return undefined;
  } catch (e) {
    return e;
  }
}

describe('shared/host/regular', () => {
  test('openRegular, readRegular, readRegularSync, and readRegularStream read regular files and enforce bounds', async () => {
    const root = tempDir('regular-');
    const file = join(root, 'data.bin');
    const empty = join(root, 'empty.bin');
    const missing = join(root, 'missing.bin');
    writeFileSync(file, 'hello world');
    writeFileSync(empty, '');

    const { fh, stat } = await openRegular(file);
    try {
      expect(stat.isFile()).toBe(true);
      expect((await readHandleMax(fh, 11)).toString('utf8')).toBe('hello world');
    } finally {
      await fh.close();
    }

    expect((await readRegular(file, 11))?.toString('utf8')).toBe('hello world');
    expect(readRegularSync(file, 11)?.toString('utf8')).toBe('hello world');
    expect((await readRegular(empty, 0))?.length).toBe(0);
    expect(readRegularSync(empty, 0)?.length).toBe(0);

    await expect(readRegular(file, 10)).rejects.toThrow('larger than 10 bytes');
    expect(() => readRegularSync(file, 10)).toThrow('larger than 10 bytes');

    expect(await readRegular(missing, 1024)).toBeNull();
    expect(readRegularSync(missing, 1024)).toBeNull();

    const chunks: Buffer[] = [];
    for await (const c of await readRegularStream(file)) chunks.push(c as Buffer);
    expect(Buffer.concat(chunks).toString('utf8')).toBe('hello world');
  });

  test('refuses directories with NotRegular (isDir: true, no .code)', async () => {
    const root = tempDir('regular-dir-');
    const sub = join(root, 'sub');
    mkdirSync(sub);

    for (const run of [() => openRegular(sub), () => readRegular(sub, 1024), () => readRegularStream(sub), () => sha256File(sub)]) {
      const err = await catchErr(run());
      expect(err).toBeInstanceOf(NotRegular);
      const nr = err as NotRegular;
      expect(nr.isDir).toBe(true);
      expect(nr.reason).toBe('dir');
      expect(nr.message).toBe('not a regular file');
      expect((nr as { code?: unknown }).code).toBeUndefined();
    }

    let syncErr: unknown;
    try {
      readRegularSync(sub, 1024);
    } catch (e) {
      syncErr = e;
    }
    expect(syncErr).toBeInstanceOf(NotRegular);
    expect((syncErr as NotRegular).isDir).toBe(true);
    expect((syncErr as NotRegular).reason).toBe('dir');
    expect((syncErr as { code?: unknown }).code).toBeUndefined();
  });

  test('follows symlinks by default and refuses them with ELOOP when noFollow is true', async () => {
    const root = tempDir('regular-link-');
    const target = join(root, 'target.txt');
    const link = join(root, 'link.txt');
    const dangling = join(root, 'dangling.txt');
    writeFileSync(target, 'secret');
    symlinkSync(target, link);
    symlinkSync(join(root, 'absent.txt'), dangling);

    expect((await readRegular(link, 1024))?.toString('utf8')).toBe('secret');
    expect(readRegularSync(link, 1024)?.toString('utf8')).toBe('secret');

    for (const p of [link, dangling]) {
      const asyncErr = (await catchErr(openRegular(p, { noFollow: true }))) as NodeJS.ErrnoException;
      expect(asyncErr).not.toBeInstanceOf(NotRegular);
      expect(['ELOOP', 'EMLINK']).toContain(asyncErr?.code ?? '');

      const readAsyncErr = (await catchErr(readRegular(p, 1024, { noFollow: true }))) as NodeJS.ErrnoException;
      expect(readAsyncErr).not.toBeInstanceOf(NotRegular);
      expect(['ELOOP', 'EMLINK']).toContain(readAsyncErr?.code ?? '');

      let syncErr: NodeJS.ErrnoException | undefined;
      try {
        readRegularSync(p, 1024, { noFollow: true });
      } catch (e) {
        syncErr = e as NodeJS.ErrnoException;
      }
      expect(syncErr).not.toBeInstanceOf(NotRegular);
      expect(['ELOOP', 'EMLINK']).toContain(syncErr?.code ?? '');
    }
  });

  test.skipIf(!isPosix)('enforces uid ownership check when uid >= 0', async () => {
    const root = tempDir('regular-uid-');
    const file = join(root, 'owned.txt');
    writeFileSync(file, 'ok');
    const me = process.getuid!();

    expect((await readRegular(file, 1024, { uid: me }))?.toString('utf8')).toBe('ok');
    expect(readRegularSync(file, 1024, { uid: me })?.toString('utf8')).toBe('ok');
    expect((await readRegular(file, 1024, { uid: -1 }))?.toString('utf8')).toBe('ok');

    const asyncErr = await catchErr(openRegular(file, { uid: me + 1 }));
    expect(asyncErr).toBeInstanceOf(NotRegular);
    expect((asyncErr as NotRegular).isDir).toBe(false);
    expect((asyncErr as NotRegular).reason).toBe('uid');

    let syncErr: unknown;
    try {
      readRegularSync(file, 1024, { uid: me + 1 });
    } catch (e) {
      syncErr = e;
    }
    expect(syncErr).toBeInstanceOf(NotRegular);
    expect((syncErr as NotRegular).reason).toBe('uid');
  });

  extended('refuses a FIFO immediately without blocking', async () => {
    if (!isPosix) return;
    const root = tempDir('regular-fifo-');
    const fifo = join(root, 'pipe');
    try {
      execFileSync('mkfifo', ['-m', '600', fifo]);
    } catch {
      return;
    }
    for (const run of [() => openRegular(fifo), () => readRegular(fifo, 1024), () => readRegularStream(fifo), () => sha256File(fifo)]) {
      const err = await catchErr(run());
      expect(err).toBeInstanceOf(NotRegular);
      expect((err as NotRegular).isDir).toBe(false);
      expect((err as NotRegular).reason).toBe('not_regular');
      expect((err as { code?: unknown }).code).toBeUndefined();
    }
    let syncErr: unknown;
    try {
      readRegularSync(fifo, 1024);
    } catch (e) {
      syncErr = e;
    }
    expect(syncErr).toBeInstanceOf(NotRegular);
    expect((syncErr as NotRegular).isDir).toBe(false);
    expect((syncErr as NotRegular).reason).toBe('not_regular');
  });
});
