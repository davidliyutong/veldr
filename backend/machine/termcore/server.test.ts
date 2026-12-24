import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { type Server } from 'node:net';
import { join } from 'node:path';
import { dirsOf, makeDirs } from '#shared/host/hostdirs.ts';
import { Fail } from '#shared/lib/fail.ts';
import { HCCode } from '#shared/proto/agentproto/index.ts';
import { HOLDER_BUILD_TIMEOUT_MS, testHolder, testTermcore } from '#shared/testdata/ptyHolder.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import * as coresocket from '../coresocket.ts';
import { listenUnix } from '../sockets.ts';
import { InternalCore } from './backend.ts';

describe('InternalCore socket occupancy guard', () => {
  const servers: Server[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
  });

  test('InternalCore.start() runs prepareCoreSocket once and rejects occupied socket with 409 before touching binaries or pty-exec', async () => {
    const spy = spyOn(coresocket, 'prepareCoreSocket');
    try {
      const root = tempDir('/tmp/tcs-');
      const dirs = dirsOf(join(root, '.s'));
      makeDirs(dirs);
      const sock = join(dirs.run, 'hc.sock');
      const execDir = join(dirs.run, 'pty-exec');
      mkdirSync(execDir, { recursive: true, mode: 0o700 });
      const oldExecSock = join(execDir, 'old.sock');
      const staleExec = await listenUnix(oldExecSock, (c) => c.destroy());
      await new Promise<void>((r) => staleExec.server.close(() => r()));
      const elevenMinAgo = new Date(Date.now() - 11 * 60_000);
      utimesSync(oldExecSock, elevenMinAgo, elevenMinAgo);

      let probes = 0;
      const live = await listenUnix(sock, (c) => {
        probes++;
        c.on('error', () => {});
        c.destroy();
      });
      servers.push(live.server);

      const ic = new InternalCore({
        dirs,
        session: 's',
        socket: sock,
        logger: () => {},
        holderBin: process.execPath,
        coreBin: process.execPath,
      });
      let err: unknown;
      try {
        await ic.start();
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(Fail);
      expect((err as Fail).code).toBe(HCCode.StartFailed);
      expect((err as Fail).status).toBe(409);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(probes).toBe(1);
      expect(ic.running).toBe(false);
      // Occupied socket must fail BEFORE starting termcore or pruning exec sockets.
      expect(existsSync(oldExecSock)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

describe.skipIf(!process.env.EXTENDED_TESTS || process.platform === 'win32')('InternalCore standalone lifecycle', () => {
  let tmpRoot = '';
  let holderBin = '';
  let coreBin = '';
  const cores: InternalCore[] = [];

  beforeAll(() => {
    tmpRoot = mkdtempSync('/tmp/tcsx-');
    holderBin = testHolder(tmpRoot);
    coreBin = testTermcore(tmpRoot);
  }, HOLDER_BUILD_TIMEOUT_MS);

  afterEach(async () => {
    for (const c of cores.splice(0)) await c.stop().catch(() => {});
  });

  afterAll(() => {
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  });

  test('clean start and stale refused socket recovery each invoke prepareCoreSocket once', async () => {
    const spy = spyOn(coresocket, 'prepareCoreSocket');
    try {
      const root1 = join(tmpRoot, 'd1');
      const dirs1 = dirsOf(join(root1, '.s'));
      makeDirs(dirs1);
      const sock1 = join(dirs1.run, 'hc.sock');
      const ic1 = new InternalCore({ dirs: dirs1, session: 's', socket: sock1, logger: () => {}, holderBin, coreBin });
      cores.push(ic1);
      await ic1.start();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(ic1.running).toBe(true);
      await ic1.stop();
      expect(ic1.running).toBe(false);

      spy.mockClear();
      const stale = await listenUnix(sock1, (c) => c.destroy());
      await new Promise<void>((r) => stale.server.close(() => r()));
      const icStale = new InternalCore({ dirs: dirs1, session: 's', socket: sock1, logger: () => {}, holderBin, coreBin });
      cores.push(icStale);
      await icStale.start();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(icStale.running).toBe(true);
      await icStale.stop();
    } finally {
      spy.mockRestore();
    }
  });
});
