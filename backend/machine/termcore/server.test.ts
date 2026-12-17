import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, rmSync, utimesSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { dirsOf, makeDirs } from '#shared/host/hostdirs.ts';
import { Fail } from '#shared/lib/fail.ts';
import { HCCode } from '#shared/proto/agentproto/index.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import * as coresocket from '../coresocket.ts';
import { listenUnix } from '../sockets.ts';
import { InternalCore } from './backend.ts';
import { encodeFrame, PtyMsgKind } from './holder.ts';
import { InternalCoreServer } from './server.ts';
import { newPersistedTerminal, TermcoreStore } from './store.ts';

function helloFrame(pid = process.pid): Buffer {
  return encodeFrame(
    PtyMsgKind.Hello,
    Buffer.from(
      JSON.stringify({
        v: 1,
        pid,
        pgid: pid,
        cols: 80,
        rows: 24,
        exited: false,
        exit_code: 0,
        signal: 0,
        ring_start_seq: 0,
        ring_end_seq: 0,
      }),
    ),
  );
}

describe('InternalCoreServer shutdown and startup cleanup', () => {
  const servers: Server[] = [];
  const cores: InternalCoreServer[] = [];

  afterEach(async () => {
    for (const c of cores.splice(0)) await c.stop({ killTerminals: false }).catch(() => {});
    for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
  });

  test('stop() aborts pending reattach backoff wait (unrefd) and in-flight attach handshake', async () => {
    const root = tempDir('/tmp/tcs-');
    const dirs = dirsOf(join(root, '.s'));
    makeDirs(dirs);
    const ptyDir = join(dirs.run, 'pty');
    mkdirSync(ptyDir, { recursive: true, mode: 0o700 });
    const holderSock = join(ptyDir, 't1.sock');
    const dbPath = join(dirs.base, 'tc.db');

    const store = TermcoreStore.open(dbPath);
    store.upsertTerminal(newPersistedTerminal('t1', { sock_path: holderSock, cols: 80, rows: 24, pid: process.pid }));
    store.close();

    // Case 1: reattach enters a long backoff wait (60_000ms); stop() must clear the unref'd timer immediately.
    let firstPeer: Socket | undefined;
    const fake1 = createServer((s) => {
      s.on('error', () => {});
      if (!firstPeer) {
        firstPeer = s;
        s.write(helloFrame());
      }
    });
    servers.push(fake1);
    await new Promise<void>((r) => fake1.listen(holderSock, r));

    const core1 = new InternalCoreServer({
      dirs,
      session: 's',
      ptyHolderBin: process.execPath,
      dbPath,
      heartbeatMs: 0,
      foregroundPollMs: 0,
      reattachWaitsMs: [60_000],
      reattachLiveWaitMs: 60_000,
    });
    cores.push(core1);
    await core1.start();

    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    let capturedTimer: ReturnType<typeof setTimeout> | undefined;
    let unrefCalled = false;
    let cleared = false;
    const waitStarted = Promise.withResolvers<void>();

    globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const handle = origSetTimeout(fn, ms, ...args);
      if (ms === 60_000) {
        capturedTimer = handle;
        const origUnref = handle.unref?.bind(handle);
        handle.unref = () => {
          unrefCalled = true;
          return origUnref ? origUnref() : handle;
        };
        waitStarted.resolve();
      }
      return handle;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
      if (handle && handle === capturedTimer) cleared = true;
      return origClearTimeout(handle);
    }) as typeof clearTimeout;

    try {
      firstPeer!.destroy();
      await waitStarted.promise;
      expect(unrefCalled).toBe(true);
      await core1.stop();
      expect(cleared).toBe(true);
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      if (capturedTimer) origClearTimeout(capturedTimer);
    }

    await new Promise<void>((r) => fake1.close(() => r()));
    servers.pop();
    rmSync(holderSock, { force: true });

    // Case 2: reattach is mid-handshake (stalled HELLO); stop() aborts attachPtyHolder immediately.
    let connects = 0;
    let initialPeer: Socket | undefined;
    const secondConnected = Promise.withResolvers<void>();
    const secondClosed = Promise.withResolvers<void>();
    const fake2 = createServer((s) => {
      s.on('error', () => {});
      connects++;
      if (connects === 1) {
        initialPeer = s;
        s.write(helloFrame());
      } else {
        secondConnected.resolve();
        s.once('close', () => secondClosed.resolve());
      }
    });
    servers.push(fake2);
    await new Promise<void>((r) => fake2.listen(holderSock, r));

    const core2 = new InternalCoreServer({
      dirs,
      session: 's',
      ptyHolderBin: process.execPath,
      dbPath,
      heartbeatMs: 0,
      foregroundPollMs: 0,
      reattachWaitsMs: [0],
      reattachTimeoutMs: 60_000,
    });
    cores.push(core2);
    await core2.start();
    initialPeer!.destroy();
    await secondConnected.promise;
    await core2.stop();
    await secondClosed.promise;
  });

  test('start() clears adopted terminals if listening on hc.sock fails', async () => {
    const root = tempDir('/tmp/tcs-');
    const dirs = dirsOf(join(root, '.s'));
    makeDirs(dirs);
    const ptyDir = join(dirs.run, 'pty');
    mkdirSync(ptyDir, { recursive: true, mode: 0o700 });
    const holderSock = join(ptyDir, 't1.sock');
    const dbPath = join(dirs.base, 'tc.db');

    const store = TermcoreStore.open(dbPath);
    store.upsertTerminal(newPersistedTerminal('t1', { sock_path: holderSock, cols: 80, rows: 24, pid: process.pid }));
    store.close();

    const fake = createServer((s) => {
      s.on('error', () => {});
      s.write(helloFrame());
    });
    servers.push(fake);
    await new Promise<void>((r) => fake.listen(holderSock, r));

    // Socket path inside a non-existent directory: adoptHolders populates
    // this.terminals, then listenUnix fails.
    const core = new InternalCoreServer({
      dirs,
      session: 's',
      ptyHolderBin: process.execPath,
      socketPath: join(root, 'missing-dir', 'hc.sock'),
      dbPath,
      heartbeatMs: 0,
      foregroundPollMs: 0,
    });
    cores.push(core);

    await expect(core.start()).rejects.toThrow();
    expect(core['terminals'].size).toBe(0);
  });

  test('InternalCore.start() runs prepareCoreSocket once per start and rejects occupied socket with 409 before pruneExec', async () => {
    const spy = spyOn(coresocket, 'prepareCoreSocket');
    try {
      // 1. Clean start invokes prepareCoreSocket exactly once.
      const root1 = tempDir('/tmp/tcs-');
      const dirs1 = dirsOf(join(root1, '.s'));
      makeDirs(dirs1);
      const sock1 = join(dirs1.run, 'hc.sock');
      const ic1 = new InternalCore({ dirs: dirs1, session: 's', socket: sock1, logger: () => {}, holderBin: process.execPath });
      await ic1.start();
      try {
        expect(spy).toHaveBeenCalledTimes(1);
        expect(ic1.running).toBe(true);
      } finally {
        await ic1.stop();
      }

      // 2. Stale refused socket is recovered with a single prepareCoreSocket call.
      spy.mockClear();
      const stale = await listenUnix(sock1, (c) => c.destroy());
      await new Promise<void>((r) => stale.server.close(() => r()));
      const icStale = new InternalCore({ dirs: dirs1, session: 's', socket: sock1, logger: () => {}, holderBin: process.execPath });
      await icStale.start();
      try {
        expect(spy).toHaveBeenCalledTimes(1);
        expect(icStale.running).toBe(true);
      } finally {
        await icStale.stop();
      }

      // 3. Occupied live socket fails with 409 StartFailed after one probe and BEFORE pruneExec removes old exec sockets.
      spy.mockClear();
      const root2 = tempDir('/tmp/tcs-');
      const dirs2 = dirsOf(join(root2, '.s'));
      makeDirs(dirs2);
      const sock2 = join(dirs2.run, 'hc.sock');
      const execDir = join(dirs2.run, 'pty-exec');
      mkdirSync(execDir, { recursive: true, mode: 0o700 });
      const oldExecSock = join(execDir, 'old.sock');
      const staleExec = await listenUnix(oldExecSock, (c) => c.destroy());
      await new Promise<void>((r) => staleExec.server.close(() => r()));
      const elevenMinAgo = new Date(Date.now() - 11 * 60_000);
      utimesSync(oldExecSock, elevenMinAgo, elevenMinAgo);

      let probes = 0;
      const live = await listenUnix(sock2, (c) => {
        probes++;
        c.on('error', () => {});
        c.destroy();
      });
      servers.push(live.server);

      const ic2 = new InternalCore({ dirs: dirs2, session: 's', socket: sock2, logger: () => {}, holderBin: process.execPath });
      let err: unknown;
      try {
        await ic2.start();
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(Fail);
      expect((err as Fail).code).toBe(HCCode.StartFailed);
      expect((err as Fail).status).toBe(409);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(probes).toBe(1);
      expect(ic2.running).toBe(false);
      // pruneExec must not have run when occupancy check rejected the start.
      expect(existsSync(oldExecSock)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});
