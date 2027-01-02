// Verifies Zig `veldr-holder` against the normative `native/veldr-holder/protocol.h`
// v1 wire contract (including rollback safety: an older TS node speaking v1 can
// adopt, interact with, and stop Zig `veldr-holder`).
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { lstat, mkdir } from 'node:fs/promises';
import { posix } from 'node:path';
import { daemonRunning } from '#shared/host/daemon.ts';
import { HOLDER_BUILD_TIMEOUT_MS, testHolder } from '#shared/testdata/ptyHolder.ts';
import {
  attachHolderV1,
  exitRecordPath,
  exitReservationPath,
  HolderV1Client,
  PtyHolderStartupError,
  readExitRecord,
  spawnHolderV1,
  type PtyExit,
} from './testdata/holderV1.ts';

const decoder = new TextDecoder();

describe.skipIf(!process.env.EXTENDED_TESTS || process.platform === 'win32')('veldr-holder (protocol.h v1)', () => {
  let tmpDir = '';
  let binPath = '';
  let seqCounter = 0;
  const activeHolders: Array<{ sockPath: string; client?: HolderV1Client; holderPid?: number }> = [];

  const nextSock = (label: string): string => posix.join(tmpDir, `${label}-${++seqCounter}.sock`);

  function waitFor(pred: () => boolean, timeoutMs = 5000, label = 'condition'): Promise<void> {
    if (pred()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const start = Date.now();
      const timer = setInterval(() => {
        if (pred()) {
          clearInterval(timer);
          resolve();
          return;
        }
        if (Date.now() - start >= timeoutMs) {
          clearInterval(timer);
          reject(new Error(`timed out after ${timeoutMs}ms waiting for ${label}`));
        }
      }, 15);
      timer.unref?.();
    });
  }

  function isProcessAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'EPERM';
    }
  }

  async function trackSpawn(label: string, opts: Omit<Parameters<typeof spawnHolderV1>[1], 'sockPath'> & { sockPath?: string }) {
    const sockPath = opts.sockPath ?? nextSock(label);
    const client = await spawnHolderV1(binPath, { ...opts, sockPath });
    activeHolders.push({ sockPath, client, holderPid: client.holderPid });
    return { sockPath, client };
  }

  beforeAll(() => {
    // Keep socket paths short (macOS sun_path limit is 104 bytes).
    tmpDir = mkdtempSync('/tmp/ph-');
    binPath = testHolder(tmpDir);
  }, HOLDER_BUILD_TIMEOUT_MS);

  afterEach(async () => {
    for (const entry of activeHolders.splice(0)) {
      if (entry.client && !entry.client.closed) {
        await entry.client.stop().catch(() => {});
      } else if (existsSync(entry.sockPath)) {
        try {
          const c = await attachHolderV1(entry.sockPath, { timeoutMs: 500 });
          await c.stop();
        } catch {
          if (entry.holderPid) {
            try {
              process.kill(entry.holderPid, 'SIGKILL');
            } catch {
              // already gone
            }
          }
        }
      }
    }
  });

  afterAll(() => {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  test('spawns /bin/sh, reports HELLO metadata, and streams DATA with advancing seq', async () => {
    const { client } = await trackSpawn('basic', {
      argv: ['/bin/sh'],
      cols: 80,
      rows: 24,
    });

    expect(client.info.v).toBe(1);
    expect(client.info.pid).toBeGreaterThan(0);
    expect(client.info.pgid).toBe(client.info.pid);
    expect(client.info.cols).toBe(80);
    expect(client.info.rows).toBe(24);
    expect(client.info.exited).toBe(false);
    expect(client.info.exit_code).toBe(0);
    expect(client.info.signal).toBe(0);

    let output = '';
    const seqs: bigint[] = [];
    client.onData((chunk, seq) => {
      seqs.push(seq);
      output += decoder.decode(chunk, { stream: true });
    });

    await client.write('printf "hello_%s\\n" pty\n');
    await waitFor(() => output.includes('hello_pty'), 5000, 'hello_pty output');
    await client.write('printf "second_%s\\n" line\n');
    await waitFor(() => output.includes('second_line'), 5000, 'second_line output');

    expect(seqs.length).toBeGreaterThanOrEqual(2);
    for (let i = 0; i < seqs.length; i++) {
      expect(seqs[i]!).toBeGreaterThan(0n);
      if (i > 0) expect(seqs[i]!).toBeGreaterThan(seqs[i - 1]!);
    }

    const st = await client.status();
    expect(st.pid).toBe(client.info.pid);
    expect(st.ring_end_seq).toBeGreaterThanOrEqual(seqs[seqs.length - 1]!);
  });

  test('an argument that reads like --detach (a relative cwd) reaches the detached holder; --detach twice is refused', async () => {
    const dir = posix.join(tmpDir, `cwd-${++seqCounter}`);
    await mkdir(posix.join(dir, '--detach'), { recursive: true });
    const sockPath = nextSock('cwd');
    const out = execFileSync(binPath, ['--detach', '--sock', sockPath, '--cwd', '--detach', '--', '/bin/sh', '-c', 'pwd; sleep 30'], {
      cwd: dir,
      encoding: 'utf8',
    });
    activeHolders.push({ sockPath, holderPid: (JSON.parse(out) as { holder_pid: number }).holder_pid });
    const client = await attachHolderV1(sockPath, { timeoutMs: 2000 });
    activeHolders[activeHolders.length - 1]!.client = client;
    let text = '';
    client.onData((d) => (text += Buffer.from(d).toString('utf8')));
    await client.replay(0n);
    for (const until = Date.now() + 5000; !text.includes('/--detach') && Date.now() < until;) await new Promise((r) => setTimeout(r, 20));
    expect(text).toContain(`${dir.split('/').pop()}/--detach`);
    expect(() =>
      execFileSync(binPath, ['--detach', '--detach', '--sock', nextSock('twice'), '--', '/bin/true'], { stdio: 'pipe' }),
    ).toThrow();
  });

  test('resizes PTY to 120x40 and stty size reports 40 120', async () => {
    const { client } = await trackSpawn('resize', {
      argv: ['/bin/sh'],
      cols: 80,
      rows: 24,
    });

    let output = '';
    client.onData((chunk) => {
      output += decoder.decode(chunk, { stream: true });
    });

    await client.resize(120, 40);
    const st = await client.status();
    expect(st.cols).toBe(120);
    expect(st.rows).toBe(40);

    await client.write('stty size\n');
    await waitFor(() => /\b40 120\b/.test(output), 5000, 'stty size 40 120');
  });

  test('hot-reattach survival: disconnect leaves shell alive, replay restores ring output, live I/O continues', async () => {
    const { sockPath, client: client1 } = await trackSpawn('reattach', {
      argv: ['/bin/sh'],
      cols: 80,
      rows: 24,
    });

    const childPid = client1.info.pid;
    let out1 = '';
    client1.onData((chunk) => {
      out1 += decoder.decode(chunk, { stream: true });
    });

    await client1.write('printf "marker_1_%s\\n" persist\n');
    await waitFor(() => out1.includes('marker_1_persist'), 5000, 'marker_1_persist on client1');

    client1.disconnect();
    expect(client1.closed).toBe(true);
    expect(isProcessAlive(childPid)).toBe(true);

    const client2 = await attachHolderV1(sockPath);
    activeHolders.push({ sockPath, client: client2 });

    expect(client2.info.pid).toBe(childPid);
    expect(client2.info.exited).toBe(false);

    let replayed = '';
    let live = '';
    let replayDone = false;
    let liveSeq = 0n;
    client2.onData((chunk, seq) => {
      const text = decoder.decode(chunk, { stream: true });
      if (!replayDone) replayed += text;
      else {
        live += text;
        liveSeq = seq;
      }
    });

    const replayEndSeq = await client2.replay(0n);
    replayDone = true;

    expect(replayEndSeq).toBeGreaterThan(0n);
    expect(replayed).toContain('marker_1_persist');

    await client2.write('printf "marker_2_%s\\n" live\n');
    await waitFor(() => live.includes('marker_2_live'), 5000, 'marker_2_live on client2');
    expect(liveSeq).toBeGreaterThan(replayEndSeq);
  });

  test('delivers SIGINT to interrupt sleep, reports EXITED { exit_code: 42, signal: 0 }, and unlinks socket', async () => {
    const { sockPath, client } = await trackSpawn('signal-exit', {
      argv: ['/bin/sh'],
      cols: 80,
      rows: 24,
    });

    let output = '';
    client.onData((chunk) => {
      output += decoder.decode(chunk, { stream: true });
    });

    const exitedPromise = new Promise<PtyExit>((resolve) => {
      client.onExit(resolve);
    });

    await client.write('printf "BEFORE_%s\\n" SLEEP; sleep 30; printf "AFTER_%s\\n" SLEEP\n');
    await waitFor(() => output.includes('BEFORE_SLEEP'), 5000, 'BEFORE_SLEEP marker');
    await new Promise((r) => setTimeout(r, 80));

    await client.signal('SIGINT');
    await client.write('printf "INTERRUPTED_%s\\n" OK\n');
    await waitFor(() => output.includes('INTERRUPTED_OK'), 5000, 'INTERRUPTED_OK after SIGINT');

    await client.write('exit 42\n');
    const exit = await exitedPromise;
    expect(exit).toEqual({ exit_code: 42, signal: 0 });

    client.disconnect();
    await waitFor(() => !existsSync(sockPath), 3000, 'socket unlink after exit');
  });

  test('an interactive shell hangs up its background jobs when the holder is stopped', async () => {
    if (!existsSync('/bin/bash')) return;
    const { client } = await trackSpawn('jobs', {
      terminal: true,
      cwd: tmpDir,
      argv: ['/bin/bash', '--noprofile', '--norc', '-i'],
      env: { HOME: tmpDir, PATH: '/bin:/usr/bin', TERM: 'xterm' },
    });
    let text = '';
    client.onData((data) => {
      text += Buffer.from(data).toString();
    });
    await client.replay(0n);
    await client.write('sleep 12 & echo job=$!\n');
    await waitFor(() => /job=\d+/.test(text), 3000, 'background job');
    const job = Number(/job=(\d+)/.exec(text)![1]);
    expect(daemonRunning(job)).toBe(true);
    await client.stop();
    await waitFor(() => !daemonRunning(job), 3000, 'session hangup');
  });

  test('creates unix socket with 0600 permissions', async () => {
    const { sockPath } = await trackSpawn('perms', {
      argv: ['/bin/sh'],
      cols: 80,
      rows: 24,
    });

    const st = await lstat(sockPath);
    expect(st.isSocket()).toBe(true);
    expect(st.mode & 0o777).toBe(0o600);
  });

  test('seamless client takeover supersedes older client and stop() cleans up child + socket', async () => {
    const { sockPath, client: client1 } = await trackSpawn('takeover', {
      argv: ['/bin/sh'],
    });
    const childPid = client1.info.pid;

    const c1Closed = new Promise<void>((resolve) => {
      client1.onClose(() => resolve());
    });

    const client2 = await attachHolderV1(sockPath);
    activeHolders.push({ sockPath, client: client2 });

    await c1Closed;
    expect(client1.closed).toBe(true);
    expect(client2.closed).toBe(false);
    expect(client2.info.pid).toBe(childPid);

    await client2.stop();
    await waitFor(() => !existsSync(sockPath), 3000, 'socket unlink after stop');
    await waitFor(() => !isProcessAlive(childPid), 3000, 'child exit after stop');
  });

  test('ring buffer wraps cleanly at configured cap and clamps replay from_seq to ring_start_seq', async () => {
    const ringCap = 65536;
    const { sockPath, client: client1 } = await trackSpawn('ring-wrap', {
      argv: ['/bin/sh'],
      ringBytes: ringCap,
    });

    let live = '';
    client1.onData((chunk) => {
      live += decoder.decode(chunk, { stream: true });
    });

    await client1.write(
      'awk \'BEGIN{for(i=0;i<1800;i++) printf "L%04d_01234567890123456789012345678901234567890123456789\\n", i; printf "WRAP_%s\\n", "END"}\'\n',
    );
    await waitFor(() => live.includes('WRAP_END'), 5000, 'WRAP_END output');

    const st = await client1.status();
    expect(st.ring_end_seq).toBeGreaterThan(BigInt(ringCap));
    expect(st.ring_start_seq).toBeGreaterThan(0n);
    expect(st.ring_end_seq - st.ring_start_seq).toBe(BigInt(ringCap));

    client1.disconnect();

    const client2 = await attachHolderV1(sockPath);
    activeHolders.push({ sockPath, client: client2 });

    let replayBytes = 0;
    let replayed = '';
    client2.onData((chunk) => {
      replayBytes += chunk.byteLength;
      replayed += decoder.decode(chunk, { stream: true });
    });

    const endSeq = await client2.replay(0n);
    expect(endSeq).toBe(st.ring_end_seq);
    expect(replayBytes).toBe(ringCap);
    expect(replayed).toContain('WRAP_END');
    expect(replayed).not.toContain('L0000_');
  });

  test('late-reattach during exit grace window still observes exit status', async () => {
    const { sockPath, client: client1 } = await trackSpawn('late-exit', {
      argv: ['/bin/sh', '-c', 'echo BYE_MSG; sleep 0.15; exit 7'],
      exitGraceMs: 3000,
    });

    client1.disconnect();
    await new Promise((r) => setTimeout(r, 350));

    expect(existsSync(sockPath)).toBe(true);
    const client2 = await attachHolderV1(sockPath);
    activeHolders.push({ sockPath, client: client2 });

    expect(client2.info.exited).toBe(true);
    expect(client2.info.exit_code).toBe(7);
    expect(client2.info.signal).toBe(0);

    let replayed = '';
    client2.onData((chunk) => {
      replayed += decoder.decode(chunk, { stream: true });
    });
    await client2.replay(0n);
    expect(replayed).toContain('BYE_MSG');

    await client2.stop();
    await waitFor(() => !existsSync(sockPath), 3000, 'socket unlink after late stop');
  });

  test('reports structured JSON startup errors on stdout distinguishing chdir vs execvp ENOENT', async () => {
    const missingDir = posix.join(tmpDir, 'no-such-dir');
    let chdirErr: unknown;
    try {
      await trackSpawn('bad-cwd', { argv: ['/bin/sh'], cwd: missingDir });
    } catch (e) {
      chdirErr = e;
    }
    expect(chdirErr).toBeInstanceOf(PtyHolderStartupError);
    expect((chdirErr as PtyHolderStartupError).stage).toBe('chdir');
    expect((chdirErr as PtyHolderStartupError).errno).toBe('ENOENT');
    expect((chdirErr as PtyHolderStartupError).code).toBe('ENOENT');

    let execErr: unknown;
    try {
      await trackSpawn('bad-exec', { argv: [posix.join(tmpDir, 'no-such-exe')], cwd: tmpDir });
    } catch (e) {
      execErr = e;
    }
    expect(execErr).toBeInstanceOf(PtyHolderStartupError);
    expect((execErr as PtyHolderStartupError).stage).toBe('execvp');
    expect((execErr as PtyHolderStartupError).errno).toBe('ENOENT');
  });

  test('pre-reserves 64-byte .exitres and renames it in place (same inode) to .exit on exit', async () => {
    const { sockPath, client } = await trackSpawn('exitres', {
      argv: ['/bin/sh', '-c', 'sleep 0.15; exit 0'],
      exitGraceMs: 100,
    });
    const resPath = exitReservationPath(sockPath);
    const exitPath = exitRecordPath(sockPath);
    expect(existsSync(resPath)).toBe(true);
    const resStat = statSync(resPath);
    expect(resStat.size).toBe(64);
    expect(resStat.mode & 0o777).toBe(0o600);

    client.disconnect();
    await waitFor(() => existsSync(exitPath), 3000, '.exit created via rename');
    expect(existsSync(resPath)).toBe(false);
    const exitStat = statSync(exitPath);
    expect(exitStat.ino).toBe(resStat.ino);
    const parsed = await readExitRecord(sockPath);
    expect(parsed?.exit_code).toBe(0);
    expect(parsed?.signal).toBe(0);
  });

  test('the program inherits the soft stack limit the holder was started with', async () => {
    // A launcher with a lowered soft limit: neither it nor the system's default may come out raised.
    const launcher = posix.join(tmpDir, 'low-stack.sh');
    writeFileSync(launcher, `#!/bin/sh\nulimit -S -s 4096 && exec '${binPath}' "$@"\n`, { mode: 0o755 });
    const out = posix.join(tmpDir, 'stack-limit');
    const sockPath = nextSock('stack');
    const client = await spawnHolderV1(launcher, { sockPath, argv: ['/bin/sh', '-c', `ulimit -S -s > '${out}'; sleep 30`] });
    activeHolders.push({ sockPath, client, holderPid: client.holderPid });
    await waitFor(() => existsSync(out) && readFileSync(out, 'utf8').endsWith('\n'), 5000, 'the stack limit');
    expect(readFileSync(out, 'utf8').trim()).toBe('4096');
  });

  test('a quiet terminal does not hold its ring in memory', async () => {
    const rssKiB = (pid: number): number =>
      process.platform === 'linux'
        ? Number(/^VmRSS:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))![1])
        : Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }));
    const small = await trackSpawn('ring-small', { argv: ['/bin/sleep', '30'], ringBytes: 64 << 10 });
    const large = await trackSpawn('ring-large', { argv: ['/bin/sleep', '30'], ringBytes: 4 << 20 });
    // Below the 4 MiB ring, above the one 2 MiB huge page Linux may back its header with.
    expect(rssKiB(large.client.holderPid!) - rssKiB(small.client.holderPid!)).toBeLessThan(3 << 10);
  });
});
