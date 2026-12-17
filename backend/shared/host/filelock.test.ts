import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { extended } from '#shared/testdata/extended.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { lockPathFor, LockTimeoutError, withFileLock } from './filelock.ts';
import { read, write } from './userfile.ts';

const temp = () => tempDir('filelock-');

/** Picks a provably absent PID (ESRCH) without spawning a subprocess. */
function findAbsentPid(): number {
  let pid = 2_000_000_000;
  while (pid > 100_000) {
    try {
      process.kill(pid, 0);
      pid--;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ESRCH') return pid;
      pid--;
    }
  }
  throw new Error('could not find an absent PID');
}

describe('filelock', () => {
  test('acquires exclusively, supports in-process re-entrancy, and leaves no lock file behind', () => {
    const dir = temp();
    const target = join(dir, 'settings.json');
    const lockPath = lockPathFor(target);

    const result = withFileLock(lockPath, () => {
      expect(fs.existsSync(lockPath)).toBe(true);
      if (process.platform !== 'win32') expect(fs.statSync(lockPath).mode & 0o777).toBe(0o600);
      return withFileLock(lockPath, () => 'nested-ok');
    });
    expect(result).toBe('nested-ok');
    expect(fs.existsSync(lockPath)).toBe(false);
    expect(fs.readdirSync(dir)).toEqual([]);

    expect(() =>
      withFileLock(lockPath, () => {
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  test.skipIf(process.platform === 'win32')('refuses symlinks and directories at the lock path', () => {
    const dir = temp();
    const target = join(dir, 'target.txt');
    fs.writeFileSync(target, 'keep');

    const linkLock = join(dir, '.a.lock');
    fs.symlinkSync(target, linkLock);
    expect(() => withFileLock(linkLock, () => 'never')).toThrow(/not a regular lock file/);
    expect(fs.readFileSync(target, 'utf8')).toBe('keep');

    const dirLock = join(dir, '.b.lock');
    fs.mkdirSync(dirLock);
    expect(() => withFileLock(dirLock, () => 'never')).toThrow(/not a regular lock file/);
  });

  test('reclaims a stale lock left by a dead PID on the same host', () => {
    const dir = temp();
    const lockPath = join(dir, '.dead.lock');

    fs.writeFileSync(lockPath, JSON.stringify({ pid: findAbsentPid(), host: hostname(), token: 'stale-token', at: Date.now() }) + '\n', {
      mode: 0o600,
    });

    const ran = withFileLock(lockPath, () => true, { timeoutMs: 0, staleMs: 60_000 });
    expect(ran).toBe(true);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'times out instead of spinning when a stale lock cannot be unlinked',
    () => {
      const dir = temp();
      const lockPath = join(dir, '.stuck.lock');
      fs.writeFileSync(lockPath, JSON.stringify({ pid: findAbsentPid(), host: hostname(), token: 'stuck-token', at: Date.now() }) + '\n', {
        mode: 0o600,
      });

      fs.chmodSync(dir, 0o555);
      try {
        expect(() => withFileLock(lockPath, () => true, { timeoutMs: 0, staleMs: 60_000 })).toThrow(LockTimeoutError);
        expect(fs.existsSync(lockPath)).toBe(true);
      } finally {
        fs.chmodSync(dir, 0o700);
      }
    },
  );

  test('reclaims an expired lock past staleMs but does not prematurely evict a fresh empty lock', () => {
    const dir = temp();
    const lockPath = join(dir, '.age.lock');

    // Fresh empty lock (simulating a writer between O_CREAT|O_EXCL and writing payload).
    fs.writeFileSync(lockPath, '', { mode: 0o600 });
    expect(() => withFileLock(lockPath, () => true, { timeoutMs: 0, staleMs: 10_000 })).toThrow(LockTimeoutError);
    expect(fs.existsSync(lockPath)).toBe(true);

    // Once mtime is past staleMs, reclamation succeeds.
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, past, past);
    expect(withFileLock(lockPath, () => 'recovered', { timeoutMs: 200, staleMs: 5_000 })).toBe('recovered');
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  extended('cross-process userfile.write serializes check-then-rename so only one concurrent writer wins', async () => {
    const dir = temp();
    const file = join(dir, 'shared.json');
    write(file, JSON.stringify({ v: 0 }));

    const worker = join(dir, 'race-worker.ts');
    const userfileUrl = new URL('./userfile.ts', import.meta.url).href;
    fs.writeFileSync(
      worker,
      `
      import { read, write, hooks } from ${JSON.stringify(userfileUrl)};
      const [file, id, barrier] = Bun.argv.slice(2);
      const { sig } = read(file);
      // Sync barrier so both processes read the same initial Sig and race into write().
      const fs = await import('node:fs');
      fs.writeFileSync(barrier + '.' + id, 'ready');
      while (!fs.existsSync(barrier + '.go')) {
        Bun.sleepSync(2);
      }
      // Pause briefly inside beforeCommit to amplify contention inside the critical section.
      try {
        write(file, JSON.stringify({ winner: id }), {
          expected: sig,
          beforeCommit() { Bun.sleepSync(25); },
        });
        console.log('OK:' + id);
      } catch (e) {
        console.log('CONFLICT:' + id + ':' + (e as Error).message);
      }
      `,
    );

    const barrier = join(dir, 'barrier');
    const p1 = Bun.spawn([process.execPath, worker, file, 'A', barrier], { stdout: 'pipe', stderr: 'pipe' });
    const p2 = Bun.spawn([process.execPath, worker, file, 'B', barrier], { stdout: 'pipe', stderr: 'pipe' });

    const deadline = Date.now() + 5000;
    while (!fs.existsSync(barrier + '.A') || !fs.existsSync(barrier + '.B')) {
      if (Date.now() > deadline) throw new Error('workers did not reach barrier');
      await Bun.sleep(5);
    }
    fs.writeFileSync(barrier + '.go', '1');

    const [out1, out2] = await Promise.all([new Response(p1.stdout).text(), new Response(p2.stdout).text()]);
    expect(await p1.exited).toBe(0);
    expect(await p2.exited).toBe(0);

    const lines = [out1.trim(), out2.trim()].sort();
    const oks = lines.filter((l) => l.startsWith('OK:'));
    const conflicts = lines.filter((l) => l.startsWith('CONFLICT:'));
    expect(oks).toHaveLength(1);
    expect(conflicts).toHaveLength(1);
    const winnerId = oks[0]!.slice('OK:'.length);
    expect(JSON.parse(read(file).data!.toString('utf8'))).toEqual({ winner: winnerId });
    expect(fs.existsSync(lockPathFor(file))).toBe(false);
  });

  extended('cross-process withFileLock serializes read-modify-write increments without lost updates', async () => {
    const dir = temp();
    const file = join(dir, 'counter.json');
    const lockPath = lockPathFor(file);
    write(file, '0');

    const worker = join(dir, 'inc-worker.ts');
    const lockUrl = new URL('./filelock.ts', import.meta.url).href;
    const userfileUrl = new URL('./userfile.ts', import.meta.url).href;
    fs.writeFileSync(
      worker,
      `
      import { withFileLock } from ${JSON.stringify(lockUrl)};
      import { read, write } from ${JSON.stringify(userfileUrl)};
      const [file, lockPath, roundsStr] = Bun.argv.slice(2);
      const rounds = Number(roundsStr);
      for (let i = 0; i < rounds; i++) {
        withFileLock(lockPath, () => {
          const { data, sig } = read(file);
          const n = Number(data?.toString('utf8') ?? '0');
          write(file, String(n + 1), { expected: sig, lock: false });
        });
      }
      `,
    );

    const workers = 4;
    const rounds = 10;
    const procs = Array.from({ length: workers }, () =>
      Bun.spawn([process.execPath, worker, file, lockPath, String(rounds)], { stdout: 'pipe', stderr: 'pipe' }),
    );
    const codes = await Promise.all(procs.map((p) => p.exited));
    expect(codes).toEqual(Array(workers).fill(0));
    expect(Number(read(file).data!.toString('utf8'))).toBe(workers * rounds);
    expect(fs.existsSync(lockPath)).toBe(false);
  });
});
