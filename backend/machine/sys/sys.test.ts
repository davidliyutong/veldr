import { afterAll, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { extended } from '#shared/testdata/extended.ts';
import {
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { createServer, connect } from 'node:net';
import { join } from 'node:path';
import { tempHome } from '../testing.ts';
import { execReplace } from './exec.ts';
import {
  AT_REMOVEDIR,
  linkGuard,
  openAtAsync,
  openDirAt,
  openNoLinks,
  openNoLinksAsync,
  readDirAt,
  renameNoReplace,
  tryLock,
  unlinkAt,
  closeQuietly,
} from './fs.ts';
import { argvOf, cwdOf, environOf, openFiles, parentOf, peerCred, socketFd, startToken, tpgidOf } from './proc.ts';

/** The name of pid's program (its comm), "" when it is gone. */
const nameOf = (pid: number): string => parentOf(pid)?.name ?? '';
import { darwin, libcPath, linux, onMusl } from './libc.ts';

const h = tempHome();
afterAll(() => h.remove());

describe('peer credentials', () => {
  test('of an accepted connection: this process and user', async () => {
    const p = join(h.home, 'peer.sock');
    const got = new Promise<{ pid: number; uid: number }>((resolve, reject) => {
      const srv = createServer((s) => {
        try {
          resolve(peerCred(socketFd(s)));
        } catch (e) {
          reject(e);
        } finally {
          s.destroy();
          srv.close();
        }
      });
      srv.listen(p, () => connect(p).on('error', () => {}));
    });
    expect(await got).toEqual({ pid: process.pid, uid: process.getuid!() });
  });
});

describe('processes', () => {
  test("a process's parent and name; none for one that is gone", () => {
    const me = parentOf(process.pid);
    expect(me?.ppid).toBe(process.ppid);
    expect(me?.name.length).toBeGreaterThan(0);
    expect(parentOf(2 ** 22 + 12345)).toBeNull();
  });

  // What a pid file records besides the number: it stays for the process,
  // across exec, and tells it from another one.
  test.skipIf(!process.env.EXTENDED_TESTS || (!linux && !darwin))("a process's start tells it from another", async () => {
    const mine = startToken(process.pid);
    expect(mine).toBeString();
    expect(startToken(process.pid)).toBe(mine);
    const child = Bun.spawn(['/bin/sh', '-c', 'read x; exec sleep 30'], { stdin: 'pipe', stdout: 'ignore' });
    try {
      const before = startToken(child.pid);
      expect(before).toBeString();
      expect(before).not.toBe(mine);
      child.stdin.write('\n');
      await child.stdin.flush();
      // After the exec: the same process, the same start.
      for (let i = 0; i < 100 && nameOf(child.pid) !== 'sleep'; i++) await Bun.sleep(10);
      expect(startToken(child.pid)).toBe(before);
    } finally {
      child.kill();
      await child.exited;
    }
    expect(startToken(child.pid)).toBeNull();
    expect(startToken(2 ** 22 + 12345)).toBeNull();
    expect(startToken(0)).toBeNull();
  });

  // macOS: what lsof reads (libproc) for this process and absent/unowned PIDs.
  test.skipIf(!darwin)("this process's open files and absent PIDs (macOS)", () => {
    const held = join(h.home, 'held.lock');
    writeFileSync(held, '');
    const fd = openSync(held, 'r');
    try {
      const mine = openFiles(process.pid, 4096);
      expect(mine).not.toBeNull();
      // libproc names the file by its real path.
      expect(mine).toContain(realpathSync(held));
    } finally {
      closeSync(fd);
    }
    expect(openFiles(2 ** 22 + 12345, 16)).toBeNull();
    expect(environOf(2 ** 22 + 12345, 1 << 20)).toBeNull();
    expect([argvOf(2 ** 22 + 12345), tpgidOf(2 ** 22 + 12345), cwdOf(2 ** 22 + 12345)]).toEqual([null, null, null]);
    // Another user's process (launchd's): not readable.
    expect(environOf(1, 1 << 20)).toBeNull();
  });

  // macOS: kern.procargs2 environment, argv, cwd and tpgid of a detached child.
  test.skipIf(!process.env.EXTENDED_TESTS || !darwin)("a child process's environment, argv, cwd and tpgid (macOS)", async () => {
    // Apple's own programs (/bin/sleep) show no environment: a program of
    // the user's. Spawn detached (setsid) so the child genuinely has no
    // controlling terminal even when tests run inside an interactive PTY.
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      env: { PATH: '/bin', SESSIONS_TEST: 'a=b c' },
      stdio: 'ignore',
      detached: true,
    });
    const exited = new Promise<void>((res) => child.once('exit', () => res()));
    try {
      // Until the child has exec'd, the environment is the parent's.
      for (let i = 0; i < 200 && environOf(child.pid!, 1 << 20)?.get('SESSIONS_TEST') === undefined; i++) await Bun.sleep(5);
      const env = environOf(child.pid!, 1 << 20);
      expect(env?.get('SESSIONS_TEST')).toBe('a=b c');
      expect(env?.get('PATH')).toBe('/bin');
      expect(argvOf(child.pid!)).toEqual([process.execPath, '-e', 'setTimeout(() => {}, 30000)']);
      expect(cwdOf(child.pid!)).toBe(realpathSync(process.cwd()));
      // Detached in a new session without a controlling terminal: no foreground group.
      expect(tpgidOf(child.pid!)).toBeNull();
    } finally {
      child.kill('SIGKILL');
      await exited;
    }
  });
});

describe('locks', () => {
  extended('an exclusive lock is held against another process', () => {
    const p = join(h.home, 'lock');
    const fd = openSync(p, 'a+', 0o600);
    try {
      expect(tryLock(fd)).toBe(true);
      const child = Bun.spawnSync([
        process.execPath,
        '-e',
        `const { tryLock } = await import(${JSON.stringify(join(import.meta.dir, 'fs.ts'))}); const fd = require('fs').openSync(${JSON.stringify(p)}, 'r'); process.exit(tryLock(fd) ? 0 : 3);`,
      ]);
      expect(child.exitCode).toBe(3);
    } finally {
      closeSync(fd);
    }
  });
});

describe('opening without links', () => {
  test('a link anywhere on the path is refused (where the system can), the last one always', () => {
    const real = join(h.home, 'real');
    mkdirSync(real);
    writeFileSync(join(real, 'f'), 'ok');
    symlinkSync(real, join(h.home, 'link'));
    symlinkSync(join(real, 'f'), join(h.home, 'flink'));
    const fd = openNoLinks(join(real, 'f'), constants.O_RDONLY);
    expect(readFileSync(fd, 'utf8')).toBe('ok');
    closeSync(fd);
    expect(() => openNoLinks(join(h.home, 'flink'), constants.O_RDONLY | constants.O_NOFOLLOW)).toThrow(/ELOOP/);
    if (linkGuard.refusedEverywhere) expect(() => openNoLinks(join(h.home, 'link', 'f'), constants.O_RDONLY)).toThrow(/ELOOP/);
  });

  test('creates with its mode', () => {
    const fd = openNoLinks(join(h.home, 'new'), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    closeSync(fd);
    expect(require('node:fs').statSync(join(h.home, 'new')).mode & 0o777).toBe(0o600);
  });

  test('a directory below another, never through a link; removal relative to it', () => {
    const top = join(h.home, 'top');
    mkdirSync(join(top, 'sub'), { recursive: true });
    writeFileSync(join(top, 'sub', 'x'), '');
    symlinkSync(join(top, 'sub'), join(top, 'via'));
    const dir = openNoLinks(top, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      expect(() => openDirAt(dir, top, 'via')).toThrow(/ELOOP|ENOTDIR/);
      const sub = openDirAt(dir, top, 'sub');
      expect(readDirAt(sub, join(top, 'sub'))).toEqual(['x']);
      unlinkAt(sub, 'x', 0);
      closeQuietly(sub);
      unlinkAt(dir, 'sub', AT_REMOVEDIR);
      expect(existsSync(join(top, 'sub'))).toBe(false);
      expect(() => unlinkAt(dir, 'missing', 0)).toThrow(/ENOENT/);
    } finally {
      closeQuietly(dir);
    }
  });
});

// The opens that wait in the runtime's pool, not on the node's thread.
describe('opening without links, asynchronously', () => {
  test('a link anywhere on the path is refused, the descriptor closed', async () => {
    const real = join(h.home, 'areal');
    mkdirSync(real);
    writeFileSync(join(real, 'f'), 'ok');
    symlinkSync(real, join(h.home, 'alink'));
    symlinkSync(join(real, 'f'), join(h.home, 'aflink'));
    const flags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;
    const fh = await openNoLinksAsync(join(real, 'f'), flags);
    expect((await fh.readFile()).toString()).toBe('ok');
    await fh.close();
    await expect(openNoLinksAsync(join(h.home, 'aflink'), flags)).rejects.toThrow(/ELOOP/);
    await expect(openNoLinksAsync(join(h.home, 'alink', 'f'), flags)).rejects.toThrow(/ELOOP/);
  });

  extended('a FIFO opened with O_NONBLOCK does not wait', async () => {
    const flags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;
    expect(Bun.spawnSync(['mkfifo', join(h.home, 'afifo')]).exitCode).toBe(0);
    const fifo = await openNoLinksAsync(join(h.home, 'afifo'), flags);
    expect((await fifo.stat()).isFIFO()).toBe(true);
    await fifo.close();
  });

  test('a name in a directory open, never a link at the name, the directory the one held', async () => {
    const top = join(h.home, 'atop');
    mkdirSync(join(top, 'sub'), { recursive: true });
    writeFileSync(join(top, 'sub', 'x'), 'x1');
    symlinkSync(join(top, 'sub', 'x'), join(top, 'sub', 'lx'));
    const dir = await open(join(top, 'sub'), constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      const flags = constants.O_RDONLY | constants.O_NONBLOCK;
      const x = await openAtAsync(dir, join(top, 'sub'), 'x', flags);
      expect((await x.readFile()).toString()).toBe('x1');
      await x.close();
      await expect(openAtAsync(dir, join(top, 'sub'), 'lx', flags)).rejects.toThrow(/ELOOP/);
      for (const bad of ['', '.', '..', 'a/b']) await expect(openAtAsync(dir, join(top, 'sub'), bad, flags)).rejects.toThrow(/EINVAL/);
      if (linux) {
        // The directory swapped for another after it was opened: the name
        // is still read in the one held.
        renameSync(join(top, 'sub'), join(top, 'old'));
        mkdirSync(join(top, 'sub'));
        writeFileSync(join(top, 'sub', 'x'), 'x2');
        const held = await openAtAsync(dir, join(top, 'sub'), 'x', flags);
        expect((await held.readFile()).toString()).toBe('x1');
        await held.close();
      }
    } finally {
      await dir.close();
    }
  });
});

describe('renaming without replacing', () => {
  test('refuses a target that exists; renames onto a free name', () => {
    const a = join(h.home, 'a');
    const b = join(h.home, 'b');
    writeFileSync(a, 'a');
    writeFileSync(b, 'b');
    expect(() => renameNoReplace(a, b)).toThrow(/EEXIST/);
    expect(readFileSync(b, 'utf8')).toBe('b');
    renameNoReplace(a, join(h.home, 'c'));
    expect(existsSync(a)).toBe(false);
    expect(readFileSync(join(h.home, 'c'), 'utf8')).toBe('a');
  });
});

describe('the C library', () => {
  test.skipIf(darwin)('is the one the process has mapped, not whatever /lib holds', () => {
    const glibc = [
      'aaaab0000000-aaaab0010000 r-xp 00000000 00:2c 123 /usr/local/bin/bun',
      'ffff80000000-ffff80180000 r-xp 00000000 00:2c 456 /usr/lib/aarch64-linux-gnu/libc.so.6',
      'ffff80200000-ffff80230000 r-xp 00000000 00:2c 789 /usr/lib/aarch64-linux-gnu/ld-linux-aarch64.so.1',
    ].join('\n');
    // A glibc process on a system with musl's package (/lib/ld-musl-* there).
    expect(libcPath(glibc)).toBe('libc.so.6');
    const musl = [
      '55555000-55556000 r-xp 00000000 08:01 1 /usr/local/bin/bun',
      '7f0000000000-7f0000090000 r-xp 00000000 08:01 2 /lib/ld-musl-x86_64.so.1',
    ].join('\n');
    expect(libcPath(musl)).toBe('/lib/ld-musl-x86_64.so.1');
    expect(libcPath(null)).toBe('libc.so.6');
    // What the node tells the hub (Info.libc), for musl's video encoder.
    expect([onMusl(glibc), onMusl(musl)]).toEqual([false, true]);
    // This process's own.
    expect(libcPath()).toMatch(/^(libc\.so\.6|\/.*ld-musl-.*)$/);
  });
});

describe('execReplace', () => {
  test('validates argv and env before calling execve', () => {
    expect(() => execReplace([], {})).toThrow(/ENOENT/);
    expect(() => execReplace([''], {})).toThrow(/ENOENT/);
    expect(() => execReplace(['/bin/true', 'a\0b'], {})).toThrow(/EINVAL/);
    expect(() => execReplace(['/bin/true'], { 'BAD=KEY': '1' })).toThrow(/EINVAL/);
    expect(() => execReplace(['/bin/true'], { OK: 'a\0b' })).toThrow(/EINVAL/);
    expect(() => execReplace([join(h.home, 'no-such-binary')], {})).toThrow(/ENOENT/);
  });

  extended('searches a long PATH and preserves env/argv across execve and ENOEXEC fallback', () => {
    const execMod = join(import.meta.dir, 'exec.ts');
    const dirGood = join(h.home, 'exec-good');
    const dirDenied = join(h.home, 'exec-denied');
    mkdirSync(dirGood, { recursive: true });
    mkdirSync(dirDenied, { recursive: true });
    // Non-executable entry earlier on PATH must be skipped (EACCES) in favor of later dirGood.
    writeFileSync(join(dirDenied, 'tool'), '#!/bin/sh\necho bad\n');
    chmodSync(join(dirDenied, 'tool'), 0o600);
    // Script WITHOUT shebang exercises the POSIX ENOEXEC -> /bin/sh fallback.
    writeFileSync(join(dirGood, 'tool'), 'printf "%s|%s|%s" "$1" "$EXEC_ENV_A" "$EXEC_ENV_B"\n');
    chmodSync(join(dirGood, 'tool'), 0o700);

    // Prefix many nonexistent PATH dirs so the loop iterates extensively before succeeding.
    const misses = Array.from({ length: 64 }, (_, i) => join(h.home, `missing-dir-${i}`));
    const pathVar = [...misses, dirDenied, dirGood].join(':');
    const bigEnv: Record<string, string> = { PATH: pathVar, EXEC_ENV_A: 'alpha', EXEC_ENV_B: 'beta' };
    for (let i = 0; i < 64; i++) bigEnv[`PAD_${i}`] = `value-${i}-${'x'.repeat(32)}`;

    const child = Bun.spawnSync([
      process.execPath,
      '-e',
      `const { execReplace } = await import(${JSON.stringify(execMod)}); execReplace(['tool', 'arg-ok'], ${JSON.stringify(bigEnv)});`,
    ]);
    expect(child.exitCode).toBe(0);
    expect(child.stdout.toString('utf8')).toBe('arg-ok|alpha|beta');
  });
});
