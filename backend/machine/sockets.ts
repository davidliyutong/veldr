// @state socket-directory-watch | Run directory and socket name | Directory change or watcher error | Recheck inode and fall back to polling | Close watcher after the last subscriber leaves | Socket inode on disk
// The unix sockets the agent serves: in the 0700 run directory, 0600, and
// bound under a temporary name that is renamed into place, so a server
// that closes (Bun removes the path it bound) never removes a socket
// another agent put at the path since.
import { chmodSync, linkSync, lstatSync, renameSync, unlinkSync, rmSync, watch, type FSWatcher } from 'node:fs';
import { lstat, readdir, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { posix } from 'node:path';
import type { Logger } from '#shared/lib/log.ts';
import { Pending, sleep } from '#shared/lib/wait.ts';
import { UNIX_PATH_BYTES } from '#shared/host/hostdirs.ts';
import { peerCred, socketFd } from './sys/proc.ts';

/** Fallback watch interval (ms) when fs.watch is unavailable, or stale-socket
 * re-probe interval while taken over by another agent. */
export const SOCKET_WATCH_MS = 2000;

const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';
const normBase = (name: string) => (CASE_INSENSITIVE_FS ? name.toLowerCase() : name);

/** Hook for tests to inspect or simulate fs.watch failures. */
export const socketWatchHooks = {
  watch(dir: string, options: { persistent?: boolean }, listener: (event: string, filename: string | Buffer | null) => void): FSWatcher {
    return watch(dir, options, listener);
  },
};

interface DirListener {
  base: string;
  onEvent: () => void;
  onError: () => void;
}

interface DirEntry {
  watcher: FSWatcher;
  listeners: Set<DirListener>;
}

const dirWatchers = new Map<string, DirEntry>();

/** Number of currently active shared directory watchers (for tests). */
export function activeDirWatcherCount(): number {
  return dirWatchers.size;
}

/** Subscribes to directory events matching base in dir, sharing one FSWatcher
 * per directory across all sockets in it. Returns an unsubscribe callback, or
 * null if fs.watch cannot watch dir. */
function subscribeDir(dir: string, base: string, onEvent: () => void, onError: () => void): (() => void) | null {
  let entry = dirWatchers.get(dir);
  if (!entry) {
    const listeners = new Set<DirListener>();
    let watcher: FSWatcher;
    try {
      watcher = socketWatchHooks.watch(dir, { persistent: false }, (_event, filename) => {
        if (filename == null || filename === '') {
          for (const l of [...listeners]) l.onEvent();
          return;
        }
        const key = normBase(posix.basename(typeof filename === 'string' ? filename : filename.toString('utf8')));
        for (const l of [...listeners]) {
          if (l.base === key) l.onEvent();
        }
      });
    } catch {
      return null;
    }
    entry = { watcher, listeners };
    dirWatchers.set(dir, entry);
    const owned = entry;
    watcher.on('error', () => {
      if (dirWatchers.get(dir) === owned) dirWatchers.delete(dir);
      try {
        owned.watcher.close();
      } catch {
        // already closed
      }
      const list = [...owned.listeners];
      owned.listeners.clear();
      for (const l of list) l.onError();
    });
  }
  const listener: DirListener = { base: normBase(base), onEvent, onError };
  entry.listeners.add(listener);
  const owned = entry;
  return () => {
    owned.listeners.delete(listener);
    if (owned.listeners.size === 0 && dirWatchers.get(dir) === owned) {
      dirWatchers.delete(dir);
      try {
        owned.watcher.close();
      } catch {
        // already closed
      }
    }
  };
}

/** The inode of what is at path, null for nothing. */
export function inode(path: string): bigint | null {
  try {
    return lstatSync(path, { bigint: true }).ino;
  } catch {
    return null;
  }
}

/** The temporary names listenUnix binds under: "." and hex digits. */
const TEMP_SOCKET = /^\.[0-9a-f]{1,14}$/;
/** listenUnix renames its temporary socket into place at once: one older
 * than this was left by a process that ended in between. */
export const TEMP_SOCKET_MAX_AGE_MS = 10 * 60_000;

/** Removes the temporary sockets of listenUnix in dir (a run directory)
 * that a process ending between its bind and its rename left. */
export async function pruneTempSockets(dir: string, now: number, logger: Logger): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!TEMP_SOCKET.test(name)) continue;
    const p = posix.join(dir, name);
    try {
      const st = await lstat(p);
      if (!st.isSocket() || now - st.mtimeMs < TEMP_SOCKET_MAX_AGE_MS) continue;
      await rm(p, { force: true });
    } catch (e) {
      logger(`prune ${name}: ${(e as Error).message}`);
    }
  }
}

/** Listens on path (0600), replacing what is there (a stale socket, or
 * another agent's, which this one takes over); the server and the
 * socket's inode. An exclusive listener never replaces another socket. */
export async function listenUnix(
  path: string,
  accept: (c: Socket) => void,
  publish: 'replace' | 'exclusive' = 'replace',
): Promise<{ server: Server; ino: bigint }> {
  const dir = posix.dirname(path);
  const available = UNIX_PATH_BYTES - Buffer.byteLength(dir) - 1;
  if (Buffer.byteLength(path) > UNIX_PATH_BYTES || available < 3) throw new Error(`unix socket path is too long: ${path}`);
  const tmp = posix.join(dir, ('.' + randomBytes(7).toString('hex')).slice(0, available));
  const server = createServer({ pauseOnConnect: true }, accept);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(tmp, () => {
      server.off('error', reject);
      resolve();
    });
  });
  try {
    chmodSync(tmp, 0o600);
    if (publish === 'exclusive') {
      // Publish only if absent, even if another server won the race while
      // we were binding. Bun unlinks the temporary name on close.
      linkSync(tmp, path);
      unlinkSync(tmp);
    } else renameSync(tmp, path);
  } catch (e) {
    server.close();
    throw e;
  }
  server.on('error', () => {});
  return { server, ino: inode(path) ?? 0n };
}

/** Whether something accepts a connection on path within 1 s (the
 * connection sends nothing and is closed again). */
export function answers(path: string, timeoutMs = 1000): Promise<boolean> {
  return new Promise((res) => {
    const c = connect(path);
    const t = setTimeout(() => {
      c.destroy();
      res(false);
    }, timeoutMs);
    c.once('connect', () => {
      clearTimeout(t);
      c.destroy();
      res(true);
    });
    c.once('error', () => {
      clearTimeout(t);
      res(false);
    });
  });
}

/** Opens a connection to the unix socket at path, aborting if signal fires. */
export async function dialUnix(path: string, signal?: AbortSignal): Promise<Socket> {
  signal?.throwIfAborted();
  const c = connect(path);
  c.on('error', () => {});
  try {
    await once(c, 'connect', signal ? { signal } : undefined);
    signal?.throwIfAborted();
    return c;
  } catch (e) {
    c.destroy();
    throw e;
  }
}

/** Waits until path's inode differs from expectedIno (returns true) or signal
 * aborts (returns false). Uses the shared directory fs.watch watcher so steady
 * sockets incur zero polling wakeups; falls back to interval polling only if
 * fs.watch fails or emits an error. */
function waitUntilLost(path: string, expectedIno: bigint, signal: AbortSignal, every: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false);
    const dir = posix.dirname(path);
    const base = posix.basename(path);
    let done = false;
    let unsub: (() => void) | null = null;
    let pollTimer: ReturnType<typeof setInterval> | undefined;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (lost: boolean) => {
      if (done) return;
      done = true;
      signal.removeEventListener('abort', onAbort);
      if (pollTimer !== undefined) {
        clearInterval(pollTimer);
        pollTimer = undefined;
      }
      if (settleTimer !== undefined) {
        clearTimeout(settleTimer);
        settleTimer = undefined;
      }
      unsub?.();
      unsub = null;
      resolve(lost);
    };

    const onAbort = () => finish(false);
    const check = () => {
      if (done || signal.aborted) return;
      if (inode(path) !== expectedIno) finish(true);
    };
    const startFallback = () => {
      if (done || signal.aborted || pollTimer !== undefined) return;
      if (settleTimer !== undefined) {
        clearTimeout(settleTimer);
        settleTimer = undefined;
      }
      unsub?.();
      unsub = null;
      pollTimer = setInterval(check, every);
    };

    signal.addEventListener('abort', onAbort, { once: true });
    unsub = subscribeDir(dir, base, check, startFallback);
    // Close any race between listenUnix() returning and the watcher attaching
    // (including async FSEvents stream startup on macOS).
    check();
    if (!done && unsub === null) {
      startFallback();
    } else if (!done) {
      settleTimer = setTimeout(() => {
        settleTimer = undefined;
        check();
      }, 80);
      settleTimer.unref?.();
    }
  });
}

/** Arms a one-shot wait on dir for events matching base, capped by timeoutMs
 * (to detect a peer killed with SIGKILL leaving a stale socket file behind)
 * and cancelled early by signal abort or cancel(). */
function watchNextDirEvent(
  dir: string,
  base: string,
  signal: AbortSignal,
  timeoutMs: number,
): { promise: Promise<void>; cancel: () => void } {
  let cancel = () => {};
  const promise = new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    let done = false;
    let unsub: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (done) return;
      done = true;
      signal.removeEventListener('abort', finish);
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      unsub?.();
      unsub = null;
      resolve();
    };
    cancel = finish;
    signal.addEventListener('abort', finish, { once: true });
    unsub = subscribeDir(dir, base, finish, () => {});
    timer = setTimeout(finish, timeoutMs);
  });
  return { promise, cancel };
}

// The packaged node holds each public listener across runtime generations.
// Only its authenticated private pipe can deliver a local client's identity.
const forwarded = new WeakMap<Socket, PeerCred>();
type Listener = { accept: (socket: Socket) => void; listening?: () => void };
let endpoints: { listeners: Map<string, Listener>; registered: EventTarget } | undefined;
export function activateSockets(run: string) {
  const listeners = new Map<string, Listener>();
  const registered = new EventTarget();
  endpoints = { listeners, registered };
  return {
    close() {
      if (endpoints?.listeners === listeners) endpoints = undefined;
    },
    names: () =>
      [...listeners.keys()].map((path) => {
        if (posix.dirname(path) !== run) throw Error('socket outside runtime directory');
        return posix.basename(path);
      }),
    published: () => {
      for (const listener of listeners.values()) listener.listening?.();
    },
    async accept(name: string, socket: Socket, peer: PeerCred, signal: AbortSignal) {
      if (peer.uid !== process.getuid!()) throw Error('invalid local peer');
      const path = posix.join(run, name);
      // A session can attach before the node sends its service selection.
      while (!listeners.has(path)) await once(registered, path, { signal });
      signal.throwIfAborted();
      const listener = listeners.get(path)!;
      forwarded.set(socket, peer);
      socket.write(Buffer.from([1]));
      listener.accept(socket);
    },
  };
}

/** Serves the socket at path until signal ends, passing each connection to
 * accept; name prefixes the log. The newest agent of the instance takes
 * the socket over: after a reconnect the agent of the old session may
 * linger until it notices, and the socket must lead to the session that
 * works. An agent removes the socket at its end only while it is still its
 * own (the same inode), and one whose socket was taken over serves it
 * again once the path is free (the newer agent gone, or killed and its
 * socket left), so the socket is served while any agent of the instance
 * runs. */
export async function serveSocket(
  name: string,
  path: string,
  accept: (c: Socket) => void,
  o: { signal: AbortSignal; logger: Logger; everyMs?: number; listening?: () => void },
): Promise<void> {
  if (endpoints) {
    if (o.signal.aborted) return;
    const { listeners, registered } = endpoints;
    if (listeners.has(path)) throw Error('duplicate local endpoint');
    listeners.set(path, { accept, listening: o.listening });
    registered.dispatchEvent(new Event(path));
    await new Promise<void>((resolve) => o.signal.addEventListener('abort', () => resolve(), { once: true }));
    listeners.delete(path);
    return;
  }
  const every = o.everyMs ?? SOCKET_WATCH_MS;
  const dir = posix.dirname(path);
  const base = posix.basename(path);
  let failed = false;
  while (!o.signal.aborted) {
    let served: { server: Server; ino: bigint } | null = null;
    try {
      served = await listenUnix(path, accept);
      failed = false;
    } catch (e) {
      if (!failed) o.logger(`${name}: ${(e as Error).message}`);
      failed = true;
    }
    if (served) {
      o.listening?.();
      const lost = await waitUntilLost(path, served.ino, o.signal, every);
      served.server.close();
      if (!lost) {
        if (inode(path) === served.ino) rmSync(path, { force: true });
        return;
      }
      o.logger(`${name}: ${path} is served by another agent of the instance; served again here once it is free`);
    } else {
      await sleep(every, o.signal);
      continue;
    }
    // Wait until nothing serves the path: wake immediately on directory events
    // (unlink/replace) and re-probe periodically in case a peer died leaving a
    // stale socket behind.
    for (;;) {
      if (o.signal.aborted) return;
      const next = watchNextDirEvent(dir, base, o.signal, every);
      if (inode(path) === null || !(await answers(path))) {
        next.cancel();
        break;
      }
      await next.promise;
    }
  }
}

export interface PeerCred {
  pid: number;
  uid: number;
}

export interface ServePeerSocketOptions {
  signal: AbortSignal;
  logger: Logger;
  everyMs?: number;
  listening?: () => void;
  /** Reads a connection's peer credentials (defaults to peerCred(socketFd(c)); override in tests). */
  peerCred?: (c: Socket) => PeerCred;
}

/** Serves the unix socket at path (serveSocket), verifying each connection's
 * peer credentials belong to this user's UID before passing (c, cred) to
 * onConn. Concurrency policy (queue vs drop) stays in onConn. */
export function servePeerSocket(
  name: string,
  path: string,
  onConn: (c: Socket, cred: PeerCred) => void,
  o: ServePeerSocketOptions,
): Promise<void> {
  const readCred = o.peerCred ?? ((s: Socket) => peerCred(socketFd(s)));
  return serveSocket(
    name,
    path,
    (c: Socket) => {
      c.on('error', () => {});
      let cred: PeerCred;
      try {
        cred = forwarded.get(c) ?? readCred(c);
      } catch (e) {
        o.logger(`${name}: refused a connection (${(e as Error).message})`);
        c.destroy();
        return;
      }
      if (cred.uid !== process.getuid!()) {
        o.logger(`${name}: refused a connection from uid ${cred.uid}`);
        c.destroy();
        return;
      }
      onConn(c, cred);
    },
    { signal: o.signal, logger: o.logger, everyMs: o.everyMs, listening: o.listening },
  );
}

/** Capture peer information on accept. Defer only the relay, in FIFO order.
 * A disconnected peer loses its place before another request can start. */
export function serveQueuedPeerSocket(
  name: string,
  path: string,
  prepare: (c: Socket, cred: PeerCred) => () => Promise<void>,
  o: ServePeerSocketOptions & { maxConns: number; maxWaiting?: number; busy?: (c: Socket) => void },
): Promise<void> {
  const active = new Pending();
  const waiting = new Set<(grant: boolean) => void>();
  const drain = () => {
    while (active.count < o.maxConns && waiting.size) waiting.values().next().value!(true);
  };
  const stop = () => {
    for (const finish of waiting) finish(false);
  };
  const accept = (c: Socket, cred: PeerCred) => {
    if (o.signal.aborted || c.destroyed) return void c.destroy();
    const relay = prepare(c, cred);
    const begin = () => {
      if (o.signal.aborted || c.destroyed || c.readableEnded) return void c.destroy();
      void active
        .track(relay())
        .catch(() => c.destroy())
        .then(drain);
    };
    if (active.count < o.maxConns) return begin();
    if (o.maxWaiting !== undefined && waiting.size >= o.maxWaiting) {
      if (o.busy) o.busy(c);
      else c.destroy();
      return;
    }
    // listenUnix pauses on accept. Observe EOF without consuming the request.
    const readable = () => {};
    const cancel = () => finish(false);
    const finish = (grant: boolean) => {
      if (!waiting.delete(finish)) return;
      c.off('readable', readable).off('end', cancel).off('close', cancel).off('error', cancel);
      if (grant) begin();
      else c.destroy();
    };
    waiting.add(finish);
    c.on('readable', readable).once('end', cancel).once('close', cancel).once('error', cancel);
  };
  o.signal.addEventListener('abort', stop, { once: true });
  return servePeerSocket(name, path, accept, o).finally(() => {
    o.signal.removeEventListener('abort', stop);
    stop();
    return active.idle();
  });
}
