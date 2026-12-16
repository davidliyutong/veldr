// Xauthority cookies, X11 socket directory security validation, peer
// credential verification and process/shell inspection.
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readFile, rename, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { posix } from 'node:path';
import { HUB_BIN } from '../../../../backend/shared/lib/brand.ts';
import type { GUIProc } from '../../../../backend/shared/proto/agentproto/index.ts';
import { tryLock, unlock } from '../../../../backend/machine/sys/fs.ts';
import { peerCred, socketFd } from '../../../../backend/machine/sys/proc.ts';
import { X11DirError, linux, type State } from './types.ts';

/** Bounds the processes of a shells request. */
const MAX_SHELLS = 512;
const XAUTH_NAME = 'MIT-MAGIC-COOKIE-1';

/** Reads uid -> username entries from a passwd file; empty on failure. */
async function passwdNames(path: string): Promise<Map<number, string>> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    return new Map();
  }
  const out = new Map<number, string>();
  for (const line of raw.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const f = line.split(':');
    if (f.length < 3 || !f[0] || !/^\d+$/.test(f[2])) continue;
    const uid = Number(f[2]);
    if (!out.has(uid)) out.set(uid, f[0]);
  }
  return out;
}

function formatUid(uid: number, names: ReadonlyMap<number, string>): string {
  const name = names.get(uid);
  return name ? `${name} (uid ${uid})` : `uid ${uid}`;
}

/** One Xauthority record for display n with family FamilyWild, which libXau
 * matches whatever the host name. */
export function xauthEntry(cookie: Uint8Array, n: number): Buffer {
  const field = (b: Uint8Array) => {
    const h = Buffer.alloc(2);
    h.writeUInt16BE(b.length);
    return Buffer.concat([h, b]);
  };
  return Buffer.concat([
    Buffer.from([0xff, 0xff]),
    field(Buffer.alloc(0)),
    field(Buffer.from(String(n))),
    field(Buffer.from(XAUTH_NAME)),
    field(cookie),
  ]);
}

/** Writes a fresh cookie for display n to the server's and the panes'
 * Xauthority files (mode 0600, replaced atomically). Each start gets a new one. */
export async function writeXauthCookie(serverAuthPath: string, xauthPath: string, n: number): Promise<void> {
  const entry = xauthEntry(randomBytes(16), n);
  for (const p of [serverAuthPath, xauthPath]) {
    await writeFile(p + '.tmp', entry, { mode: 0o600 });
    await rename(p + '.tmp', p);
  }
}

/** Whether pid is a process, also another user's. */
export function pidExists(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The process and user listening on a unix socket ("@name": abstract). */
export function peerOf(path: string, timeoutMs = 1000): Promise<{ pid: number; uid: number } | null> {
  return new Promise((resolve) => {
    const c = connect({ path: path.startsWith('@') ? '\0' + path.slice(1) : path });
    const done = (v: { pid: number; uid: number } | null) => {
      clearTimeout(t);
      c.destroy();
      resolve(v);
    };
    const t = setTimeout(() => done(null), timeoutMs);
    c.once('error', () => done(null));
    c.once('connect', () => {
      try {
        done(peerCred(socketFd(c)));
      } catch {
        done(null);
      }
    });
  });
}

/** The sockets an X client may reach for display socket path: on Linux libxcb
 * tries the abstract name first, and anyone can bind it. */
export function xListeners(socketPath: string): string[] {
  return linux ? ['@' + socketPath, socketPath] : [socketPath];
}

export async function ownerOf(path: string): Promise<number | null> {
  try {
    return (await lstat(path)).uid;
  } catch {
    return null;
  }
}

export async function lockPid(lockPath: string): Promise<number> {
  try {
    return Number.parseInt((await readFile(lockPath, 'utf8')).trim(), 10) || 0;
  } catch {
    return 0;
  }
}

/** Checks whether the socket directory cannot be used to mislead us: a real
 * directory owned by root or us, sticky if group or others may write it.
 * The X server creates it when it is missing. Returns an X11DirError
 * describing the specific problem, or null when safe. */
export async function checkX11Dir(xTmp: string, me: number, passwdPath = '/etc/passwd'): Promise<X11DirError | null> {
  const dir = `${xTmp}/.X11-unix`;
  let st;
  try {
    st = await lstat(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return new X11DirError(`cannot inspect ${dir}: ${(e as Error).message}`, { code: 'x11_dir_stat', path: dir });
  }
  if (!st.isDirectory()) {
    if (st.isSymbolicLink()) {
      return new X11DirError(`${dir} is a symbolic link, not a directory; replace it with a real directory owned by root (mode 1777)`, {
        code: 'x11_dir_symlink',
        path: dir,
      });
    }
    return new X11DirError(`${dir} is not a directory; replace it with a real directory owned by root (mode 1777)`, {
      code: 'x11_dir_not_dir',
      path: dir,
    });
  }
  const mode = (st.mode & 0o7777).toString(8).padStart(4, '0');
  if (st.uid !== 0 && st.uid !== me) {
    const names = await passwdNames(passwdPath);
    const owner = formatUid(st.uid, names);
    const user = formatUid(me, names);
    const fix = `sudo chown root:root ${dir} && sudo chmod 1777 ${dir}`;
    return new X11DirError(
      `${dir} is owned by ${owner} (mode ${mode}), not root or ${user}: the directory owner can replace other users' X11 sockets even with the sticky bit. Fix on the machine: ${fix}`,
      { code: 'x11_dir_owner', path: dir, owner, user, mode },
    );
  }
  if ((st.mode & 0o022) !== 0 && (st.mode & 0o1000) === 0) {
    const ownedBySelf = st.uid === me && me !== 0;
    const fix = ownedBySelf ? `chmod 1777 ${dir}` : `sudo chmod 1777 ${dir}`;
    return new X11DirError(
      `${dir} has mode ${mode} (writable by group or others without the sticky bit): other users could replace X11 sockets in it. Fix on the machine: ${fix}`,
      { code: 'x11_dir_mode', path: dir, mode, ...(ownedBySelf ? { owned_by_self: true } : {}) },
    );
  }
  return null;
}

/** Whether display n can serve this instance: no lock file, socket or
 * listener of another user (who could pose as our X server and receive
 * the cookie and the user's keystrokes), and any live server on it is
 * the one this instance started (st.pid). */
export async function isDisplayUsable(socketPath: string, lockPath: string, st: State, me: number): Promise<boolean> {
  const lockOwner = await ownerOf(lockPath);
  if (lockOwner !== null) {
    if (lockOwner !== me) return false;
    const pid = await lockPid(lockPath);
    if (pid > 0 && pidExists(pid) && pid !== st.pid) return false;
  }
  const sockOwner = await ownerOf(socketPath);
  if (sockOwner !== null && sockOwner !== me) return false;
  for (const l of xListeners(socketPath)) {
    const p = await peerOf(l);
    if (p && (p.uid !== me || p.pid !== st.pid)) return false;
  }
  return true;
}

/** Whether the server this instance started serves display n: every
 * socket a client may reach answers with that process and our user. */
export async function isDisplayRunning(socketPath: string, n: number, st: State, me: number): Promise<boolean> {
  if (!st.pid || st.display !== n) return false;
  for (const l of xListeners(socketPath)) {
    const p = await peerOf(l);
    if (!p || p.uid !== me || p.pid !== st.pid) return false;
  }
  return true;
}

/** Whether pid is one of the instance's own processes that uses the display
 * without showing anything: this node, an agent of either build, a display
 * keeper or the GUI helper. */
export async function ownClient(pid: number): Promise<boolean> {
  if (pid === process.pid) return true;
  let argv: string[];
  try {
    argv = (await readFile(`/proc/${pid}/cmdline`, 'latin1')).split('\0');
  } catch {
    return false;
  }
  if (argv.length < 2 || !posix.basename(argv[0]).startsWith(HUB_BIN)) return false;
  return ['gui-keep', 'gui-wm', 'gui-probe', 'agent', 'node'].includes(argv[1]);
}

/** The processes among pids that are this user's: their executable's name
 * and whether they were started with display in their environment. */
export async function inspectShells(pids: readonly string[], display: string): Promise<GUIProc[]> {
  const out: GUIProc[] = [];
  for (const a of pids.slice(0, MAX_SHELLS)) {
    if (!/^\d+$/.test(a)) continue;
    const pid = Number(a);
    if (pid <= 1) continue;
    const dir = `/proc/${pid}`;
    let env: Buffer;
    try {
      env = await readFile(`${dir}/environ`);
    } catch {
      continue; // gone, or another user's
    }
    // Still in exec (the kernel sets the environment after the parent
    // sees it start), or started without any environment: unknown, so
    // the pane is left alone.
    if (env.length === 0) continue;
    const comm = (await readFile(`${dir}/comm`, 'utf8').catch(() => '')).trim();
    const p: GUIProc = { pid, comm };
    if (env.toString('latin1').split('\0').includes(`DISPLAY=${display}`)) p.display = true;
    out.push(p);
  }
  return out;
}

/** For the keeper: the lock file is free (no keeper runs). */
export async function keeperFree(lockPath: string): Promise<boolean> {
  const f = await open(lockPath, constants.O_CREAT | constants.O_RDWR, 0o600);
  try {
    if (!tryLock(f.fd)) return false;
    unlock(f.fd);
    return true;
  } finally {
    await f.close();
  }
}
