// The local machine (Linux and macOS): its node of this build, reached on
// the node's socket, started from the machine build installed for this
// platform when none answers, as `node dial` does for a hub that comes
// over ssh. The node is the same program a remote machine runs; the hub
// installs it where an ssh upload would put it (~/<AGENT_DIR>/<version>),
// the executable from the hub's own copy, checked by its digest.
import { spawn } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ServiceMachine } from '#shared/host/machine-network.ts';
import { network } from '#shared/host/network.ts';
import { dialMachine } from './dial.ts';
import { AGENT_DIR, HUB_BIN } from '#shared/lib/brand.ts';
import { sha256File } from '#shared/host/checksum.ts';
import { dirsFor } from '#shared/host/hostdirs.ts';
import { withoutForeignRuntimeVars } from '#shared/lib/bunenv.ts';
import type { Logger } from '#shared/lib/log.ts';
import { CLIENT_ID, Session } from './session.ts';
import { archiveMember, nodeBuild, buildVersion, type BuildSource, type MachineBuild } from './builds.ts';
import { installScript } from './ssh.ts';

/** The agent runs on Linux and macOS; on Windows the hub reaches SSH
 * machines only. */
export const LOCAL_SUPPORTED = process.platform === 'linux' || process.platform === 'darwin';

/** This platform as machine builds are named (x64 is amd64). */
export function localPlatform(): { os: string; arch: string } {
  const arch = process.arch === 'x64' ? 'amd64' : process.arch;
  return { os: process.platform, arch };
}

/** Installs a build where an upload would put it, unless it is there; the
 * file to run and the node build it is. It is installed by the script an
 * ssh upload runs (checked by its digest), from what the hub has (its own
 * executable, for its own platform). */
export async function installBuild(b: MachineBuild, home: string, signal?: AbortSignal): Promise<{ exe: string; build: string }> {
  signal?.throwIfAborted();
  const d = await b.digests(signal ? { signal } : {});
  signal?.throwIfAborted();
  const dir = join(home, AGENT_DIR, buildVersion(d.exe));
  const exe = join(dir, HUB_BIN);
  const valid = async () => {
    const stat = lstatSync(exe, { throwIfNoEntry: false });
    if (!stat) return false;
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid!() || (stat.mode & 0o7777) !== 0o700)
      throw new Error('unsafe local machine build');
    return (await sha256File(exe, { noFollow: true, uid: process.getuid!() })) === d.exe;
  };
  if (!(await valid())) {
    const p = await b.load(d, signal);
    // Archive loading is shared. A cancelled caller never launches its
    // installer even if the other callers still need the download.
    signal?.throwIfAborted();
    const script = installScript({
      dir: '$D',
      name: HUB_BIN,
      exe: d.exe,
      ...(p.kind === 'archive' && d.archive ? { archive: { digest: d.archive, member: archiveMember(b.key) } } : {}),
    });
    const sh = spawn('/bin/sh', ['-c', script], {
      env: { ...withoutForeignRuntimeVars(process.env), HOME: home, D: dir },
      // A shell alone defers TERM while it waits for tar or the staged
      // host probe. Give the install a private process group.
      detached: true,
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let err = '';
    sh.stderr!.setEncoding('utf8').on('data', (c: string) => (err = (err + c).slice(-4096)));
    sh.stdin!.on('error', () => {});
    const stop = () => {
      sh.stdin?.destroy();
      if (sh.exitCode !== null || sh.signalCode !== null || !sh.pid || sh.pid <= 1) return;
      try {
        process.kill(-sh.pid, 'SIGTERM');
      } catch {
        sh.kill('SIGTERM');
      }
    };
    signal?.addEventListener('abort', stop, { once: true });
    try {
      const finished = new Promise<number | null>((resolve, reject) => sh.once('error', reject).once('close', resolve));
      sh.stdin!.end(p.bytes);
      const code = await finished;
      signal?.throwIfAborted();
      if (code !== 0) throw new Error(`install the machine build: ${err.trim() || `status ${code}`}`);
    } finally {
      signal?.removeEventListener('abort', stop);
    }
    if (!(await valid())) throw new Error('invalid local machine build');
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
  opts.signal?.throwIfAborted();
  const { home } = dirsFor(opts.instance);
  const { os, arch } = localPlatform();
  const build = await opts.builds({ os, arch, ...(os === 'linux' ? { libc: localLibc() } : {}) }, opts.signal);
  const { exe } = await installBuild(build, home, opts.signal);
  opts.signal?.throwIfAborted();
  const env = withoutForeignRuntimeVars(process.env);
  if (opts.sshConnection) env.SSH_CONNECTION = opts.sshConnection;
  else delete env.SSH_CONNECTION;
  const identity = JSON.stringify(['local', opts.instance, exe]);
  const adopted = network ? await network.tryAdopt(identity).catch(() => ({ status: 'none' as const })) : { status: 'none' as const };
  if (adopted.status === 'adopted') {
    const transport = ServiceMachine.adopted(network!, { ...adopted, identity, onStderr: opts.logger });
    if (opts.signal?.aborted) {
      transport.close();
      opts.signal.throwIfAborted();
    }
    try {
      const cancel = () => session.close();
      const session = new Session(transport, () => opts.signal?.removeEventListener('abort', cancel));
      if (adopted.kind === 'yamux') {
        void transport.exited().then((code) => session.finish(new Error(`node dial exited (${code})`)));
      }
      opts.signal?.addEventListener('abort', cancel, { once: true });
      return session;
    } catch (err) {
      transport.close();
      throw err;
    }
  }
  const { process: child, mux: conn } = dialMachine({
    identity,
    executable: exe,
    args: ['node', 'dial', '--instance', opts.instance, '--client', CLIENT_ID],
    env,
    cwd: home,
    onStderr: opts.logger,
  });
  try {
    const cancel = () => session.close();
    const session = new Session(conn, () => opts.signal?.removeEventListener('abort', cancel));
    void child.exited().then((code) => session.finish(new Error(`node dial exited (${code})`)));
    opts.signal?.addEventListener('abort', cancel, { once: true });
    return session;
  } catch (err) {
    child.close();
    throw err;
  }
}
