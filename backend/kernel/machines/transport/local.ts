// The local machine (Linux and macOS): its node of this build, reached on
// the node's socket, started from the machine build installed for this
// platform when none answers, as `node dial` does for a hub that comes
// over ssh. The node is the same program a remote machine runs; the hub
// installs it where an ssh upload would put it (~/<AGENT_DIR>/<version>),
// the executable from the hub's own copy, checked by its digest.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { VERSION, type NodeInfo } from '#shared/proto/agentproto/index.ts';
import { AGENT_DIR, HUB_BIN } from '#shared/lib/brand.ts';
import { connectNode, nodeDirs } from '#shared/host/nodedial.ts';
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
  const dirs = nodeDirs(opts.instance);
  const { exe, info } = await installLocal(opts.builds, dirs.home, opts.signal);
  const conn = await connectNode(dirs, { ...opts, client: CLIENT_ID }, info, {
    command: [exe],
    env: withoutForeignRuntimeVars(process.env),
  });
  return new Session(conn, () => conn.destroy());
}
