import { describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { extended } from '#shared/testdata/extended.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { acquireExclusiveLock, COMMIT_LOCK_NAME, lockPathFor, LockTimeoutError, withFileLock } from './filelock.ts';
import { read, write } from './userfile.ts';

const temp = () => tempDir('filelock-');

describe('filelock', () => {
  test('acquires exclusively, supports in-process re-entrancy, and keeps one 0600 persistent lock file per directory', () => {
    const dir = temp();
    const a = join(dir, 'settings.json');
    const b = join(dir, 'machines.json');
    const lockPath = lockPathFor(a);
    expect(lockPath).toBe(join(dir, COMMIT_LOCK_NAME));
    expect(lockPathFor(b)).toBe(lockPath);

    const result = withFileLock(lockPath, () => {
      expect(fs.existsSync(lockPath)).toBe(true);
      if (process.platform !== 'win32') expect(fs.statSync(lockPath).mode & 0o777).toBe(0o600);
      return withFileLock(lockPath, () => 'nested-ok');
    });
    expect(result).toBe('nested-ok');
    expect(fs.readdirSync(dir)).toEqual([COMMIT_LOCK_NAME]);
    expect(fs.statSync(lockPath).size).toBe(0);

    expect(() =>
      withFileLock(lockPath, () => {
        throw new Error('boom');
      }),
    ).toThrow('boom');
    // Releasing after an exception allows immediate re-acquisition with timeoutMs: 0.
    expect(withFileLock(lockPath, () => 'after-error', { timeoutMs: 0 })).toBe('after-error');
  });

  test('rejects contended acquisition immediately with LockTimeoutError when timeoutMs is 0', () => {
    const dir = temp();
    const lockPath = lockPathFor(join(dir, 'settings.json'));
    const holder = acquireExclusiveLock(lockPath, { timeoutMs: 0 });
    try {
      expect(() => acquireExclusiveLock(lockPath, { timeoutMs: 0 })).toThrow(LockTimeoutError);
      expect(() => withFileLock(lockPath, () => 'never', { timeoutMs: 0 })).toThrow(LockTimeoutError);
    } finally {
      holder.release();
      holder.release(); // idempotent
    }
    expect(withFileLock(lockPath, () => 'acquired', { timeoutMs: 0 })).toBe('acquired');
  });

  test('same-process contended acquisition throws LockTimeoutError without opening or closing the held lock file', () => {
    const dir = temp();
    const lockPath = lockPathFor(join(dir, 'settings.json'));
    const holder = acquireExclusiveLock(lockPath, { timeoutMs: 0 });
    const openSpy = spyOn(fs, 'openSync');
    const closeSpy = spyOn(fs, 'closeSync');
    try {
      expect(() => acquireExclusiveLock(lockPath, { timeoutMs: 0 })).toThrow(LockTimeoutError);
      expect(() => withFileLock(lockPath, () => 'never', { timeoutMs: 0 })).toThrow(LockTimeoutError);
      if (process.platform !== 'win32') {
        const aliasDir = join(temp(), 'dir-alias');
        fs.symlinkSync(dir, aliasDir);
        expect(() => acquireExclusiveLock(join(aliasDir, COMMIT_LOCK_NAME), { timeoutMs: 0 })).toThrow(LockTimeoutError);
      }
      expect(openSpy).not.toHaveBeenCalled();
      expect(closeSpy).not.toHaveBeenCalled();
    } finally {
      openSpy.mockRestore();
      closeSpy.mockRestore();
      holder.release();
    }
    expect(withFileLock(lockPath, () => 'acquired', { timeoutMs: 0 })).toBe('acquired');
  });

  extended('same-process contended acquisition preserves the OS lock against another process', async () => {
    const dir = temp();
    const lockPath = lockPathFor(join(dir, 'settings.json'));
    const lockUrl = new URL('./filelock.ts', import.meta.url).href;
    const probeScript = join(dir, 'probe.ts');
    fs.writeFileSync(
      probeScript,
      `
      import { acquireExclusiveLock, LockTimeoutError } from ${JSON.stringify(lockUrl)};
      try {
        const lock = acquireExclusiveLock(Bun.argv[2]!, { timeoutMs: 0 });
        lock.release();
        console.log('ACQUIRED');
      } catch (e) {
        if (e instanceof LockTimeoutError) console.log('BUSY');
        else throw e;
      }
      `,
    );

    const probe = async () => {
      const child = Bun.spawn([process.execPath, probeScript, lockPath], { stdout: 'pipe', stderr: 'pipe' });
      const out = (await new Response(child.stdout).text()).trim();
      expect(await child.exited).toBe(0);
      return out;
    };

    const holder = acquireExclusiveLock(lockPath, { timeoutMs: 0 });
    try {
      // Failed same-process retry must NOT close an fd on the lock file and drop the POSIX fcntl lock.
      expect(() => acquireExclusiveLock(lockPath, { timeoutMs: 0 })).toThrow(LockTimeoutError);
      expect(await probe()).toBe('BUSY');
    } finally {
      holder.release();
    }
    expect(await probe()).toBe('ACQUIRED');
  });

  test.skipIf(process.platform === 'win32')('refuses symlinks and directories at the lock path and tightens loose modes to 0600', () => {
    const dir = temp();
    const target = join(dir, 'target.txt');
    fs.writeFileSync(target, 'keep');

    const linkLock = join(dir, '.a.lock');
    fs.symlinkSync(target, linkLock);
    expect(() => withFileLock(linkLock, () => 'never', { timeoutMs: 0 })).toThrow(/not a regular file/);
    expect(fs.readFileSync(target, 'utf8')).toBe('keep');

    const dirLock = join(dir, '.b.lock');
    fs.mkdirSync(dirLock);
    expect(() => withFileLock(dirLock, () => 'never', { timeoutMs: 0 })).toThrow(/not a regular file/);

    const looseLock = join(dir, '.c.lock');
    fs.writeFileSync(looseLock, '', { mode: 0o644 });
    fs.chmodSync(looseLock, 0o644);
    expect(withFileLock(looseLock, () => 'ok', { timeoutMs: 0 })).toBe('ok');
    expect(fs.statSync(looseLock).mode & 0o777).toBe(0o600);
  });

  extended('cross-process SIGKILL releases the kernel lock immediately without stale-age waits', async () => {
    const dir = temp();
    const lockPath = lockPathFor(join(dir, 'settings.json'));
    const lockUrl = new URL('./filelock.ts', import.meta.url).href;
    const holderScript = join(dir, 'holder.ts');
    fs.writeFileSync(
      holderScript,
      `
      import { acquireExclusiveLock } from ${JSON.stringify(lockUrl)};
      const lock = acquireExclusiveLock(Bun.argv[2]!, { timeoutMs: 0 });
      console.log('HELD');
      await new Promise(() => {});
      lock.release();
      `,
    );

    const child = Bun.spawn([process.execPath, holderScript, lockPath], { stdout: 'pipe', stderr: 'pipe' });
    try {
      const reader = child.stdout.getReader();
      const { value } = await reader.read();
      expect(new TextDecoder().decode(value).trim()).toBe('HELD');

      // While child is alive, non-blocking acquisition fails immediately.
      expect(() => withFileLock(lockPath, () => 'never', { timeoutMs: 0 })).toThrow(LockTimeoutError);

      // SIGKILL terminates the child without running cleanup; the kernel releases the lock immediately.
      child.kill(9);
      await child.exited;

      expect(withFileLock(lockPath, () => 'recovered', { timeoutMs: 0 })).toBe('recovered');
    } finally {
      child.kill(9);
      await child.exited;
    }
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
      import { read, write } from ${JSON.stringify(userfileUrl)};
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
    expect(fs.existsSync(lockPathFor(file))).toBe(true);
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
    expect(fs.existsSync(lockPath)).toBe(true);
  });
});
