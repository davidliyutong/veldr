import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discard } from '#shared/lib/log.ts';
import { dialNodeSocket } from '#shared/host/nodedial.ts';
import { NodeOp } from '#shared/proto/agentproto/index.ts';
import { Reader, writeLine } from '#shared/lib/streamio.ts';
import { duplexPair } from 'node:stream';
import type { Socket } from 'node:net';
import { activateSockets, activeDirWatcherCount, dialUnix, servePeerSocket, serveSocket, socketWatchHooks } from './sockets.ts';
import { until } from './testing.ts';

describe('serveSocket', () => {
  test('the waking connection waits for its own endpoint after a session attaches', async () => {
    const run = tmpdir();
    const registry = activateSockets(run);
    const life = new AbortController();
    const [local, client] = duplexPair();
    const options = { signal: life.signal, logger: discard };
    const received: string[] = [];
    const pending = registry.accept('late.sock', local as Socket, { pid: process.pid, uid: process.getuid!() }, life.signal);
    const other = serveSocket('other', join(run, 'other.sock'), () => received.push('other'), options);
    const late = serveSocket('late', join(run, 'late.sock'), () => received.push('late'), options);
    try {
      await pending;
      expect(received).toEqual(['late']);
    } finally {
      life.abort();
      local.destroy();
      client.destroy();
      await Promise.all([other, late]);
      registry.close();
    }
  });
  test('shares one directory watcher per run dir, closes on abort, and falls back when fs.watch throws', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sock-watch-'));
    try {
      const baseline = activeDirWatcherCount();
      const ac = new AbortController();
      const s1 = join(dir, 'a.sock');
      const s2 = join(dir, 'b.sock');
      const p1 = serveSocket('a', s1, (c) => c.destroy(), { signal: ac.signal, logger: discard, everyMs: 60_000 });
      const p2 = serveSocket('b', s2, (c) => c.destroy(), { signal: ac.signal, logger: discard, everyMs: 60_000 });
      await until(() => existsSync(s1) && existsSync(s2), 'both sockets listening');
      // Both sockets in the same directory share one FSWatcher.
      expect(activeDirWatcherCount()).toBe(baseline + 1);
      ac.abort();
      await Promise.all([p1, p2]);
      expect(activeDirWatcherCount()).toBe(baseline);

      // Fallback to polling when fs.watch throws.
      const origWatch = socketWatchHooks.watch;
      socketWatchHooks.watch = () => {
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      };
      try {
        const ac2 = new AbortController();
        const s3 = join(dir, 'c.sock');
        const p3 = serveSocket('c', s3, (c) => c.destroy(), { signal: ac2.signal, logger: discard, everyMs: 25 });
        await until(() => existsSync(s3), 'fallback socket listening');
        expect(activeDirWatcherCount()).toBe(baseline);
        rmSync(s3, { force: true });
        await until(() => existsSync(s3), 'fallback poll re-binds after unlink');
        ac2.abort();
        await p3;
      } finally {
        socketWatchHooks.watch = origWatch;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('dialUnix and servePeerSocket', () => {
  test('dialUnix connects to a listening socket, rejects on missing path, and respects AbortSignal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sock-dial-'));
    const sock = join(dir, 'echo.sock');
    const ac = new AbortController();
    const handshake = new AbortController();
    let withholdReply = false;
    const server = servePeerSocket(
      'echo',
      sock,
      (c, cred) => {
        if (withholdReply) {
          c.once('data', () => handshake.abort(new Error('dial withdrawn'))).resume();
          return;
        }
        void writeLine(c, { pid: cred.pid, uid: cred.uid }).finally(() => c.end());
      },
      { signal: ac.signal, logger: discard, everyMs: 50 },
    );
    try {
      await until(() => existsSync(sock), 'echo socket listening');

      // Pre-aborted signal fails immediately before connecting.
      const aborted = new AbortController();
      aborted.abort(new Error('nope'));
      await expect(dialUnix(sock, aborted.signal)).rejects.toThrow('nope');

      // Missing socket rejects with error.
      await expect(dialUnix(join(dir, 'missing.sock'))).rejects.toThrow();

      // Successful dial receives peer credentials from same-UID server.
      const c = await dialUnix(sock);
      try {
        const line = await new Reader(c).line(4096);
        const got = JSON.parse(line) as { pid: number; uid: number };
        expect(got.pid).toBe(process.pid);
        expect(got.uid).toBe(process.getuid!());
      } finally {
        c.destroy();
      }

      // Once the peer has a request, cancellation must still end the hello wait.
      withholdReply = true;
      await expect(dialNodeSocket(sock, { op: NodeOp.Serve }, undefined, handshake.signal)).rejects.toThrow('dial withdrawn');
    } finally {
      ac.abort();
      await server;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('servePeerSocket refuses foreign UIDs and unreadable peer credentials with exact log prefixes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sock-peer-'));
    const sock = join(dir, 'guard.sock');
    const logs: string[] = [];
    const accepted: number[] = [];
    let mode: 'foreign' | 'error' | 'own' = 'foreign';
    const ac = new AbortController();
    const server = servePeerSocket(
      'guard',
      sock,
      (c, cred) => {
        accepted.push(cred.pid);
        void writeLine(c, { ok: true }).finally(() => c.end());
      },
      {
        signal: ac.signal,
        logger: (line) => logs.push(line),
        everyMs: 50,
        peerCred: () => {
          if (mode === 'foreign') return { pid: 999, uid: process.getuid!() + 1 };
          if (mode === 'error') throw new Error('getsockopt failed');
          return { pid: process.pid, uid: process.getuid!() };
        },
      },
    );
    try {
      await until(() => existsSync(sock), 'guard socket listening');

      // Foreign UID is refused and logged.
      const c1 = await dialUnix(sock);
      await expect(new Reader(c1).line(4096)).rejects.toThrow();
      c1.destroy();
      expect(accepted).toEqual([]);
      expect(logs).toContain(`guard: refused a connection from uid ${process.getuid!() + 1}`);

      // Peer credential lookup failure is refused and logged.
      mode = 'error';
      const c2 = await dialUnix(sock);
      await expect(new Reader(c2).line(4096)).rejects.toThrow();
      c2.destroy();
      expect(accepted).toEqual([]);
      expect(logs).toContain('guard: refused a connection (getsockopt failed)');

      // Same UID succeeds.
      mode = 'own';
      const c3 = await dialUnix(sock);
      try {
        expect(JSON.parse(await new Reader(c3).line(4096))).toEqual({ ok: true });
        expect(accepted).toEqual([process.pid]);
      } finally {
        c3.destroy();
      }
    } finally {
      ac.abort();
      await server;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
