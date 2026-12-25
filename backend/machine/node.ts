// A machine's node: the agent as a service, a process of its own that
// listens on the instance's <run>/node.sock and serves every client that
// connects as a session of one agent (agent.ts): the local hub as well as
// hubs that came over ssh (`node dial`). It runs detached from its
// clients, in a session of its own, and ends once it has had no client for
// NodeIdle. Its clients are the connections on the socket and the agent's
// sessions that came another way (a hub's session upgraded to QUIC, whose
// connection on the socket then ends).
//
// One node serves an instance (run/node.lock, flock). A client of a newer
// build (agentproto.newer) starts a node of its own build, which takes the
// socket over (NodeOp.Takeover): the old node gives up socket and lock,
// tells its sessions' hubs to move (Op.NodeDrain), and ends once they
// left, at the latest after DRAIN_MAX_MS. A client of an older build uses
// the node as it is: the protocol only grows.
import { closeSync, openSync, rmSync, watch, type FSWatcher } from 'node:fs';
import { access } from 'node:fs/promises';
import type { Server, Socket } from 'node:net';
import { posix } from 'node:path';
import { dirsFor, makeDirs } from '#shared/host/hostdirs.ts';
import { takeNodeReadyFd, writeNodeReady, writeNodeReadyError } from '#shared/host/nodestart.ts';
import { preloadNativeAddon } from '#shared/native/index.ts';
import type { Logger } from '#shared/lib/log.ts';
import { Reader } from '#shared/lib/streamio.ts';
import { NodeOp, readLine, writeLine, type NodeHello, type NodeInfo, type Reply } from '#shared/proto/agentproto/index.ts';
import { pairDuplex } from '#shared/proto/yamux.ts';
import { Agent } from './agent.ts';
import { holdNodeLease } from './corelease.ts';
import { nodeSocket } from '#shared/host/nodedial.ts';
import { askTakeover } from './dial.ts';
import type { MachineSide } from './feature.ts';
import { selfInfo } from './self.ts';
import { inode, listenUnix } from './sockets.ts';
import { tryLock } from './sys/fs.ts';
import { peerCred, socketFd } from './sys/proc.ts';

export interface NodeTiming {
  /** How long a node runs without a client. */
  idleMs: number;
  /** How long a node taking over waits for the lock the old one gives up. */
  takeoverWaitMs: number;
  /** How long a node that was taken over serves the sessions that have
   * not moved: the longest bounded request. */
  drainMaxMs: number;
  /** Fallback interval (ms) to check that this build still exists when fs.watch is unavailable. */
  buildCheckMs: number;
  /** How long a client has to say hello. */
  helloMs: number;
}

export const NODE_TIMING: NodeTiming = {
  idleMs: 15_000,
  takeoverWaitMs: 5000,
  drainMaxMs: 10 * 60_000,
  buildCheckMs: 60_000,
  helloMs: 10_000,
};

/** Hook for tests to simulate fs.watch failures on the build file's directory. */
export const nodeWatchHooks = {
  watch(dir: string, options: { persistent?: boolean }, listener: (event: string, filename: string | Buffer | null) => void): FSWatcher {
    return watch(dir, options, listener);
  },
};

export interface NodeOptions {
  instance: string;
  logger: Logger;
  features: MachineSide[];
  /** Ask the running node to give way. */
  takeover?: boolean;
  /** Ends the node (SIGTERM, SIGINT). */
  signal?: AbortSignal;
  timing?: Partial<NodeTiming>;
  /** This build (tests give another). */
  me?: NodeInfo;
  /** The file this build runs from; the node retires once it is gone. */
  build?: string;
  /** Reads a connection's peer credentials (tests give another). */
  peerCred?: (c: Socket) => { pid: number; uid: number };
  /** The executable the commands in <data dir>/bin run (Agent's exe). */
  exe?: string;
  /** Gets the node's agent once it serves (tests). */
  onAgent?: (agent: Agent) => void;
  /** Optional readiness pipe fd (defaults to `${ENV_PREFIX}NODE_READY_FD`). */
  readyFd?: number;
}

/** Serves the instance's node until it has had no client for idleMs, a
 * client asks it to stop, it was taken over and its clients left, or
 * signal ends. Returns at once when another node serves the instance,
 * unless takeover, which asks that node to give way. */
export async function runNode(o: NodeOptions): Promise<void> {
  let readyFd: number | undefined = o.readyFd ?? takeNodeReadyFd();
  const signalReady = () => {
    const fd = readyFd;
    readyFd = undefined;
    writeNodeReady(fd);
  };
  const signalError = (e: unknown) => {
    const fd = readyFd;
    readyFd = undefined;
    writeNodeReadyError(fd, e);
  };
  const t = { ...NODE_TIMING, ...o.timing };
  const log = o.logger;
  let dirs;
  let sock: string;
  let lock: number | null = null;
  const releaseLock = () => {
    if (lock !== null) closeSync(lock);
    lock = null;
  };
  const me = o.me ?? selfInfo();
  try {
    dirs = dirsFor(o.instance);
    makeDirs(dirs);
    // Preload the embedded/sibling Rust native addon into the process cache so
    // synchronous callers (e.g. `createYamux` on accepted connections) use Rust
    // `net-yamux` with 50ms LEDBAT instead of falling back to pure-TS Yamux.
    await preloadNativeAddon({ hostDir: dirs.host, instance: o.instance }).catch((e) => {
      log(`native addon preload skipped: ${(e as Error).message}`);
    });
    sock = nodeSocket(dirs.run);
    lock = openSync(posix.join(dirs.run, 'node.lock'), 'a+', 0o600);
    if (!tryLock(lock)) {
      if (!o.takeover) {
        releaseLock();
        signalReady();
        return;
      }
      try {
        await askTakeover(sock, me);
      } catch (e) {
        throw new Error(`take over: ${(e as Error).message}`, { cause: e });
      }
      const deadline = Date.now() + t.takeoverWaitMs;
      while (!tryLock(lock)) {
        if (Date.now() > deadline) throw new Error('take over: the running node keeps its lock');
        await new Promise((r) => setTimeout(r, 20));
      }
    }
  } catch (e) {
    releaseLock();
    signalError(e);
    throw e;
  }

  const stopped = new AbortController();
  const stop = () => stopped.abort();
  o.signal?.addEventListener('abort', stop, { once: true });
  let clients = 0;
  let gone = false;
  let draining = false;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let agent: Agent | null = null;
  /** Whether a client is there: a connection on the socket, or a session
   * of the agent that came another way (QUIC). */
  const busy = () => clients > 0 || (agent?.sessionCount ?? 0) > 0;
  const idleFrom = () => {
    clearTimeout(idle);
    if (stopped.signal.aborted) return;
    idle = setTimeout(() => !busy() && stop(), t.idleMs);
  };
  /** The last client left: a node taken over ends, another waits idleMs. */
  const left = () => {
    if (busy()) return;
    if (draining) stop();
    else idleFrom();
  };
  let server: Server | null = null;
  let ino = 0n;
  /** Gives the socket (removed when unlink: nobody takes it over) and the
   * lock up: no new client reaches this node, which ends once its clients
   * have left. */
  const leave = (unlink: boolean) => {
    if (gone) return;
    gone = true;
    server?.close();
    if (unlink) {
      // Only while it is this node's: a node that took over has its own.
      try {
        if (inode(sock) === ino) rmSync(sock, { force: true });
      } catch {
        // gone
      }
    }
    releaseLock();
  };

  const serving = new Set<Promise<void>>();
  const accept = (c: Socket) => {
    if (gone) return void c.destroy();
    clients++;
    clearTimeout(idle);
    const p = serveClient(c)
      .catch((e) => log(`client: ${(e as Error).message}`))
      .finally(() => {
        serving.delete(p);
        clients--;
        left();
      });
    serving.add(p);
  };

  const serveClient = async (c: Socket) => {
    c.on('error', () => {});
    try {
      let uid = -1;
      try {
        uid = (o.peerCred ?? ((s: Socket) => peerCred(socketFd(s))))(c).uid;
      } catch (e) {
        log(`refused a connection (${(e as Error).message})`);
        return;
      }
      if (uid !== process.getuid!()) {
        log(`refused a connection of uid ${uid}`);
        return;
      }
      const reader = new Reader(c);
      const timer = setTimeout(() => c.destroy(), t.helloMs);
      let hello: NodeHello;
      try {
        hello = await readLine<NodeHello>(reader);
      } catch {
        return;
      } finally {
        clearTimeout(timer);
      }
      if (hello.op !== NodeOp.Serve && hello.op !== NodeOp.Stop && hello.op !== NodeOp.Takeover) {
        await writeLine(c, { ok: false, error: `unknown node op ${JSON.stringify(hello.op)}` } satisfies Reply).catch(() => {});
        return;
      }
      await writeLine(c, { ok: true, node: me } satisfies Reply);
      switch (hello.op) {
        case NodeOp.Serve: {
          const rest = reader.release();
          await agent!.serve(rest === c ? c : pairDuplex(rest, c), hello.client ?? '', hello.ssh_connection ?? '');
          return;
        }
        case NodeOp.Stop:
          log('asked to stop');
          stop();
          return;
        case NodeOp.Takeover:
          if (hello.node) await takenOver(hello.node);
          return;
      }
    } finally {
      c.destroy();
    }
  };

  let takingOver = false;
  /** Gives way to the node next: the socket and lock are its, and the hubs
   * are told to move. */
  const takenOver = async (next: NodeInfo) => {
    if (takingOver) return;
    takingOver = true;
    log(`taken over by build ${next.build} (version ${next.version}, pid ${next.pid ?? 0}); draining`);
    // Detach standalone termcore BEFORE releasing node.lock when handing over to
    // a different build (upgrade or rollback), so the successor never probes a
    // half-closing hc.sock or races an in-flight ensure. A same-build restart
    // keeps standalone termcore running so active terminal viewers never disconnect.
    // Either way this node starts no core from here on: a hub that lost its
    // terminals still asks it to before it hears of the drain.
    if (agent) {
      const budgetMs = Math.min(Math.floor(t.takeoverWaitMs / 2), 3000);
      const ac = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          agent.hc.handOver(next.build !== me.build, ac.signal).catch((e) => {
            if (!ac.signal.aborted) log(`termcore: ${(e as Error).message}`);
          }),
          new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              ac.abort(new Error('takeover detach timed out'));
              resolve();
            }, budgetMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    leave(false);
    agent?.drain(next);
    // Ends once its clients left: the one that asked is one of them.
    draining = true;
    setTimeout(stop, t.drainMaxMs).unref();
  };

  let lease: number | undefined;
  let stopBuildWatch: () => void = () => {};

  try {
    lease = holdNodeLease(dirs.run);
    // Holding the lock, what is at the path is a dead node's or the one a
    // node taking leave left for this one.
    ({ server, ino } = await listenUnix(sock, accept));
    log(`serving ${sock} (build ${me.build}, version ${me.version}, pid ${me.pid ?? process.pid})`);
    agent = new Agent({
      instance: o.instance,
      dirs,
      logger: log,
      features: o.features,
      peerCred: o.peerCred,
      exe: o.exe,
      onSessionEnd: left,
    });
    o.onAgent?.(agent);
    void agent.hc.adopt(agent.signal).catch((e) => log(`termcore: ${(e as Error).message}`));
    signalReady();
    idleFrom();
    const build = o.build;
    // Watch the build file's directory for removal/rename so the node retires
    // immediately without polling; fall back to a relaxed poll only if fs.watch
    // cannot watch the directory or emits an error. The check is asynchronous
    // and never stacked: the node's thread never waits on a hung home.
    let checking = false;
    let recheck = false;
    let buildWatcher: FSWatcher | undefined;
    let retirePoll: ReturnType<typeof setInterval> | undefined;
    let buildSettle: ReturnType<typeof setTimeout> | undefined;
    stopBuildWatch = () => {
      if (retirePoll !== undefined) {
        clearInterval(retirePoll);
        retirePoll = undefined;
      }
      if (buildSettle !== undefined) {
        clearTimeout(buildSettle);
        buildSettle = undefined;
      }
      if (buildWatcher) {
        try {
          buildWatcher.close();
        } catch {
          // already closed
        }
        buildWatcher = undefined;
      }
    };
    const checkBuild = () => {
      if (gone || !build) return;
      if (checking) {
        recheck = true;
        return;
      }
      checking = true;
      access(build)
        .then(
          () => {},
          (e: NodeJS.ErrnoException) => {
            if (e.code !== 'ENOENT' || gone) return;
            // A build removed (a development build, an uninstalled one):
            // a node started from another file takes the new clients.
            log(`${build} is gone; taking no new client`);
            stopBuildWatch();
            leave(true);
            if (!busy()) stop();
            else draining = true;
          },
        )
        .finally(() => {
          checking = false;
          if (recheck && !gone) {
            recheck = false;
            checkBuild();
          }
        });
    };
    if (build) {
      const startBuildFallback = () => {
        if (gone || stopped.signal.aborted || retirePoll !== undefined) return;
        stopBuildWatch();
        retirePoll = setInterval(checkBuild, t.buildCheckMs);
        retirePoll.unref?.();
      };
      const buildDir = posix.dirname(build);
      const buildBase = posix.basename(build);
      const matchBase = process.platform === 'darwin' ? buildBase.toLowerCase() : buildBase;
      try {
        buildWatcher = nodeWatchHooks.watch(buildDir, { persistent: false }, (_event, filename) => {
          if (gone || stopped.signal.aborted) return;
          if (filename == null || filename === '') {
            checkBuild();
            return;
          }
          const name = posix.basename(typeof filename === 'string' ? filename : filename.toString('utf8'));
          if ((process.platform === 'darwin' ? name.toLowerCase() : name) === matchBase) checkBuild();
        });
        buildWatcher.on('error', startBuildFallback);
        // Close any race where the build vanished before fs.watch attached or
        // during async FSEvents stream startup on macOS.
        checkBuild();
        buildSettle = setTimeout(() => {
          buildSettle = undefined;
          checkBuild();
        }, 80);
        buildSettle.unref?.();
      } catch {
        checkBuild();
        startBuildFallback();
      }
    }
    await new Promise<void>((r) => (stopped.signal.aborted ? r() : stopped.signal.addEventListener('abort', () => r(), { once: true })));
    stopBuildWatch();
    clearTimeout(idle);
  } catch (e) {
    signalError(e);
    throw e;
  } finally {
    stopBuildWatch();
    leave(true);
    o.signal?.removeEventListener('abort', stop);
    try {
      await agent?.close();
      await Promise.race([Promise.allSettled([...serving]), new Promise((r) => setTimeout(r, 5000))]);
    } finally {
      if (lease !== undefined) closeSync(lease);
    }
    log('stopped');
  }
}
