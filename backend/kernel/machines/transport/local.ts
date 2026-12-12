// The local machine (Linux and macOS): its node of this build, reached on
// the node's socket, started from the machine build installed for this
// platform when none answers, as `node dial` does for a hub that comes
// over ssh. The node is the same program a remote machine runs; the hub
// installs it where an ssh upload would put it (~/<AGENT_DIR>/<version>),
// the executable from the hub's own copy, checked by its digest.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import { NodeOp, VERSION, newer, readLine, writeLine, type NodeHello, type NodeInfo, type Reply } from '#shared/proto/agentproto/index.ts';
import { AGENT_DIR, HUB_BIN } from '#shared/lib/brand.ts';
import { dirsFor, makeDirs } from '#shared/host/hostdirs.ts';
import { nodeReadyFail, startDetachedNode, type NodeReadyResult } from '#shared/host/nodestart.ts';
import { withoutForeignRuntimeVars } from '#shared/lib/bunenv.ts';
import type { Logger } from '#shared/lib/log.ts';
import { failFromSystemError } from '#shared/lib/syserr.ts';
import { Reader } from '#shared/lib/streamio.ts';
import { pairDuplex } from '#shared/proto/yamux.ts';
import { CLIENT_ID, Session } from './session.ts';
import { archiveMember, nodeBuild, buildVersion, type BuildSource, type MachineBuild } from './builds.ts';
import { installScript } from './ssh.ts';

/** The agent runs on Linux and macOS; on Windows the hub reaches SSH
 * machines only. */
export const LOCAL_SUPPORTED = process.platform === 'linux' || process.platform === 'darwin';

/** How long a client waits for a node it started. */
export let nodeStartWaitMs = 15_000;

/** This platform as machine builds are named (x64 is amd64). */
export function localPlatform(): { os: string; arch: string } {
  const arch = process.arch === 'x64' ? 'amd64' : process.arch;
  return { os: process.platform, arch };
}

const nodeSocket = (run: string) => join(run, 'node.sock');

/** Installs a build where an upload would put it, unless it is there; the
 * file to run and the node build it is. It is installed by the script an
 * ssh upload runs (checked by its digest), from what the hub has (its own
 * executable, for its own platform). */
export async function installBuild(b: MachineBuild, home: string, signal?: AbortSignal): Promise<{ exe: string; build: string }> {
  const d = await b.digests(signal ? { signal } : {});
  const dir = join(home, AGENT_DIR, buildVersion(d.exe));
  const exe = join(dir, HUB_BIN);
  if (!existsSync(exe)) {
    const p = await b.load(d, signal);
    const script = installScript({
      dir: '$D',
      name: HUB_BIN,
      exe: d.exe,
      ...(p.kind === 'archive' && d.archive ? { archive: { digest: d.archive, member: archiveMember(b.key) } } : {}),
    });
    const sh = spawn('/bin/sh', ['-c', script], {
      env: { ...withoutForeignRuntimeVars(process.env), D: dir },
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let err = '';
    sh.stderr!.setEncoding('utf8').on('data', (c: string) => (err = (err + c).slice(-4096)));
    sh.stdin!.on('error', () => {});
    sh.stdin!.end(p.bytes);
    const code = await new Promise<number | null>((resolve, reject) => sh.once('error', reject).once('close', resolve));
    if (code !== 0) throw new Error(`install the machine build: ${err.trim() || `status ${code}`}`);
  }
  return { exe, build: nodeBuild(d) };
}

/** This machine's C library (Linux): the one this process runs on. */
function localLibc(): 'glibc' | 'musl' {
  try {
    return readFileSync('/proc/self/maps', 'utf8').includes('/ld-musl-') ? 'musl' : 'glibc';
  } catch {
    return 'glibc';
  }
}

/** Installs the machine build for this platform where an upload would put
 * it, unless it is there; its path and build. */
export async function installLocal(builds: BuildSource, home: string, signal?: AbortSignal): Promise<{ exe: string; info: NodeInfo }> {
  const { os, arch } = localPlatform();
  const b = await builds({ os, arch, ...(os === 'linux' ? { libc: localLibc() } : {}) });
  const { exe, build } = await installBuild(b, home, signal);
  const file = exe;
  return {
    exe,
    info: {
      build,
      version: VERSION,
      // Unix nanoseconds, as the nodes write them (precise to about 256 ns
      // as a double: enough to order two builds).
      exe_time: Number(statSync(file, { bigint: true }).mtimeNs),
      pid: process.pid,
    },
  };
}

/** Says hello on the node's socket; the connection and the node's build. */
function dialNodeSocket(sock: string, hello: NodeHello): Promise<{ conn: Socket; node?: NodeInfo }> {
  return new Promise((resolve, reject) => {
    const c = connect(sock);
    const timer = setTimeout(() => c.destroy(new Error('node: no answer')), 10_000);
    c.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    c.once('connect', async () => {
      try {
        await writeLine(c, hello);
        const r = new Reader(c);
        const rep = await readLine<Reply>(r);
        clearTimeout(timer);
        if (!rep.ok) {
          c.destroy();
          return reject(new Error(`node: ${rep.error ?? ''}`));
        }
        // The session's first bytes (a keepalive) may have come with the
        // reply: they are read from what the Reader hands on.
        const rest = r.release();
        c.removeAllListeners('error');
        resolve({ conn: rest === c ? c : (pairDuplex(rest, c) as Socket), node: rep.node });
      } catch (e) {
        clearTimeout(timer);
        c.destroy();
        reject(e);
      }
    });
  });
}

/** Connects to the local machine's node of this build, starting it when
 * none answers, or taking over from an older one. */
export async function dialNode(opts: {
  instance: string;
  builds: BuildSource;
  sshConnection?: string;
  logger: Logger;
  signal?: AbortSignal;
}): Promise<Session> {
  if (!LOCAL_SUPPORTED) throw new Error('the local machine needs Linux or macOS');
  const dirs = dirsFor(opts.instance);
  try {
    makeDirs(dirs);
  } catch (e) {
    throw failFromSystemError(e, 'start_failed', 502);
  }
  const { exe, info: me } = await installLocal(opts.builds, dirs.home, opts.signal);
  const sock = nodeSocket(dirs.run);
  const hello: NodeHello = {
    op: NodeOp.Serve,
    node: me,
    client: CLIENT_ID,
    ...(opts.sshConnection ? { ssh_connection: opts.sshConnection } : {}),
  };
  // usable: this build's node, or a newer one.
  const usable = (n?: NodeInfo) => !!n && (n.build === me.build || !newer(me, n));
  const session = (c: Socket) => new Session(c, () => c.destroy());

  let first: { conn: Socket; node?: NodeInfo } | null = null;
  try {
    first = await dialNodeSocket(sock, hello);
  } catch {
    // none answers
  }
  if (first && usable(first.node)) return session(first.conn);
  if (first) {
    first.conn.destroy();
    if (first.node) opts.logger(`node: build ${me.build} (${me.version}) takes over from ${first.node.build} (${first.node.version})`);
  }
  // Nothing that would make the executable run other code (bunenv.ts).
  const launched = startDetachedNode({
    command: [exe],
    instance: opts.instance,
    hostDir: dirs.host,
    takeover: first !== null,
    env: withoutForeignRuntimeVars(process.env),
  });
  let readyResult: NodeReadyResult | undefined;
  const readyWait = launched.ready.then((r) => {
    readyResult = r;
  });
  const throwIfReadyError = (): void => {
    if (readyResult?.kind === 'error') {
      throw nodeReadyFail(readyResult.code, readyResult.detail);
    }
  };

  const deadline = Date.now() + nodeStartWaitMs;
  let lastErr: unknown;
  try {
    for (;;) {
      if (opts.signal?.aborted) throw opts.signal.reason;
      throwIfReadyError();
      try {
        const c = await dialNodeSocket(sock, hello);
        if (usable(c.node)) return session(c.conn);
        c.conn.destroy(); // the old node, still giving way
      } catch (e) {
        lastErr = e;
      }
      throwIfReadyError();
      if (Date.now() > deadline) {
        // The node that would not give way still serves.
        try {
          return session((await dialNodeSocket(sock, hello)).conn);
        } catch (e) {
          throw new Error(`no node answers on ${sock}; see ${join(dirs.host, 'node.log')}: ${(e as Error).message ?? lastErr}`);
        }
      }
      let sleepTimer: ReturnType<typeof setTimeout> | undefined;
      const sleep = new Promise<void>((r) => {
        sleepTimer = setTimeout(r, 50);
      });
      if (readyResult === undefined) await Promise.race([readyWait, sleep]);
      else await sleep;
      if (sleepTimer !== undefined) clearTimeout(sleepTimer);
    }
  } finally {
    launched.dispose();
  }
}
