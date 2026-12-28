import { describe, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extended } from '../../../../backend/shared/testdata/extended.ts';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import { waitFor } from '../../../../backend/kernel/testing.ts';
import { AgentProcesses, Tail } from '../agentproc.ts';

const SH = '/bin/sh';
const env = { PATH: process.env.PATH ?? '/usr/bin:/bin' };
const timing = { grace: 200, term: 300, drain: 200 };

async function readAll(s: ReadableStream<Uint8Array>): Promise<string> {
  let out = '';
  const r = s.getReader();
  for (;;) {
    const { value, done } = await r.read();
    if (done) return out;
    out += new TextDecoder().decode(value);
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('agent processes', () => {
  test('a program gets its input, its output is read, its standard error kept at the end', async () => {
    const procs = new AgentProcesses();
    const p = await procs.spawn([SH, '-c', 'cat; echo oops >&2; exit 3'], { cwd: tmpdir(), env });
    const w = p.stdin.getWriter();
    await w.write(new TextEncoder().encode('hello\n'));
    await w.close();
    expect(await readAll(p.stdout)).toBe('hello\n');
    await p.exited;
    await p.stop(timing);
    expect(p.status()).toBe('exit status 3');
    expect(p.stderr()).toBe('oops\n');
    expect(procs.size).toBe(0);
  });

  extended('a slow protocol reader sees the final frame and stderr before exit', async () => {
    const dir = tempDir('agent-tail-');
    const data = 'x'.repeat(256 << 10) + 'final-frame\n';
    writeFileSync(join(dir, 'data'), data);
    const procs = new AgentProcesses();
    const p = await procs.spawn([SH, '-c', 'cat data; echo diagnostic >&2; exit 7'], { cwd: dir, env, drain: 2000 });
    const reader = p.stdout.getReader();
    let received = '';
    let atExit = '';
    const exit = p.exited.then(() => {
      atExit = received;
    });
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        await Bun.sleep(5);
        received += new TextDecoder().decode(value);
      }
      await exit;
      expect(atExit.length).toBe(data.length);
      expect(atExit.endsWith('final-frame\n')).toBe(true);
      expect(p.status()).toBe('exit status 7');
      expect(p.stderr()).toBe('diagnostic\n');
    } finally {
      await p.stop(timing);
    }
  });

  test('cancellation during holder resolution ends startup without waiting for the helper', async () => {
    const pending = Promise.withResolvers<string>();
    const resolving = Promise.withResolvers<void>();
    const procs = new AgentProcesses({
      holder: () => {
        resolving.resolve();
        return pending.promise;
      },
    });
    const ac = new AbortController();
    const start = procs.spawn([SH, '-c', 'exit 1'], { cwd: tmpdir(), env, signal: ac.signal });
    await resolving.promise;
    ac.abort(Error('cancelled startup'));
    await expect(start).rejects.toThrow('cancelled startup');
    pending.resolve('/no/holder');
    expect(procs.size).toBe(0);
    await procs.close();
  });

  test('a program that cannot start is refused', async () => {
    const procs = new AgentProcesses();
    await expect(procs.spawn(['/no/such/program'], { cwd: tmpdir(), env })).rejects.toThrow();
    await expect(procs.spawn(['relative'], { cwd: tmpdir(), env })).rejects.toThrow('absolute');
  });

  extended('stop: input closed first, then SIGTERM, then SIGKILL for a program that ignores both', async () => {
    const dir = tempDir('agentproc-');
    const procs = new AgentProcesses();
    // Ignores SIGTERM and its input's end; a program it left in its group
    // writes its pid.
    const p = await procs.spawn(
      [SH, '-c', `trap '' TERM HUP INT; (trap '' TERM; sleep 30) & echo $! > ${dir}/bg; while :; do sleep 1; done`],
      {
        cwd: dir,
        env,
      },
    );
    await waitFor('bg pid written', () => existsText(join(dir, 'bg')));
    const bg = Number(readFileSync(join(dir, 'bg'), 'utf8'));
    expect(alive(bg)).toBe(true);
    const t0 = Date.now();
    await p.stop(timing);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(timing.grace + timing.term - 50);
    expect(p.status()).toBe('signal: SIGKILL');
    await waitFor('bg exited', () => !alive(bg));
    expect(alive(bg)).toBe(false);
    expect(p.groupAlive()).toBe(false);
  });

  test('what a program left in its group goes once it exited', async () => {
    const dir = tempDir('agentproc-');
    const procs = new AgentProcesses();
    const p = await procs.spawn([SH, '-c', `sleep 30 & echo $! > ${dir}/bg; exit 0`], { cwd: dir, env });
    await p.exited;
    const bg = Number(readFileSync(join(dir, 'bg'), 'utf8'));
    expect(alive(bg)).toBe(true);
    expect(procs.size).toBe(1);
    await p.stop(timing);
    await waitFor('bg exited', () => !alive(bg));
    expect(alive(bg)).toBe(false);
    expect(procs.size).toBe(0);
  });

  test('the registry signals every live group', async () => {
    const procs = new AgentProcesses();
    const a = await procs.spawn([SH, '-c', 'sleep 30'], { cwd: tmpdir(), env });
    const b = await procs.spawn([SH, '-c', 'sleep 30'], { cwd: tmpdir(), env });
    procs.signal('SIGKILL');
    await Promise.all([a.exited, b.exited]);
    expect([a.status(), b.status()]).toEqual(['signal: SIGKILL', 'signal: SIGKILL']);
    await Promise.all([a.stop(timing), b.stop(timing)]);
    expect(procs.size).toBe(0);
  });

  test('the tail keeps the last bytes as text', () => {
    const t = new Tail(4);
    t.write(Buffer.from('abcdef'));
    expect(t.toString()).toBe('cdef');
    t.write(Buffer.from('gh'));
    expect(t.toString()).toBe('efgh');
    const u = new Tail(3);
    u.write(Buffer.from('é€', 'utf8')); // 2 + 3 bytes: the euro sign's 3
    expect(u.toString()).toBe('€');
  });
});

function existsText(p: string): boolean {
  try {
    return readFileSync(p, 'utf8').trim() !== '';
  } catch {
    return false;
  }
}
