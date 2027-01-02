// Lays out a namespace's directories on a host. The data directory
// (~/.<slug>[-<instance>]) is on the user's home, which several hosts may
// share (NFS); what belongs to one host is kept apart:
//
//   - run, host-local and private: sockets, locks, pid files, the display's
//     files. In /run/user/<uid> (tmpfs, one per host) where the system has
//     it, else <data>/run-<hostid.id>. Long paths use a short private
//     directory directly under /tmp.
//   - host, <data>/hosts/<host>: this host's persistent files that
//     must not be shared (executables replaced while another host runs
//     them, code-server's state, logs). A new one is named with the
//     host's id (hostid.fileKey); one an earlier release named after the
//     host's name is adopted where it is (hostentry.ts).
//
// Everything else in the data directory may be shared: files named per
// host (databases), or by content (agent builds).
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, realpathSync, type Stats } from 'node:fs';
import { chmod, lstat, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import * as brand from '../lib/brand.ts';
import { Fail } from '../lib/fail.ts';
import { resolveHostEntry } from './hostentry.ts';
import * as hostid from './hostid.ts';

/** A namespace's directories on this host. */
export interface Dirs {
  /** The user's home directory. */
  home: string;
  /** The namespace's data directory, ~/<brand.dataDir(instance)>. */
  base: string;
  /** base/hosts/<host>, this host's persistent files (hostDir). */
  host: string;
  /** This host's private runtime directory of base (runDir). */
  run: string;
}

/** The directory of the data directory holding the hosts' directories. */
export const HOSTS_DIR = 'hosts';
/** The usable address bytes, with space for the terminating NUL. */
export const UNIX_PATH_BYTES = process.platform === 'darwin' ? 103 : 107;
/** The longest final socket name in the runtime directory is bridge.sock. */
const SOCKET_NAME_BYTES = 11;

/** The directories of instance, without creating them. */
export function dirsFor(instance: string): Dirs {
  if (!brand.validInstance(instance)) throw new Error(`invalid instance name ${JSON.stringify(instance)}`);
  return dirsOf(join(userHomeDir(), brand.dataDir(instance)));
}

/** The user's home directory: $HOME (%USERPROFILE% on Windows), never
 * the password database's, so that a process given another HOME (the
 * tests) stays in it; an error when it is not set. */
export function userHomeDir(): string {
  const [name, home] = process.platform === 'win32' ? ['%USERPROFILE%', process.env.USERPROFILE] : ['$HOME', process.env.HOME];
  if (!home) throw new Error(`${name} is not defined`);
  if (!isAbsolute(home)) throw new Error(`${name} must be absolute`);
  return home;
}

/** The user's cache directory: %LOCALAPPDATA% on Windows, ~/Library/Caches
 * on macOS, else $XDG_CACHE_HOME when absolute or ~/.cache. */
export function userCacheDir(): string {
  const home = (process.platform === 'win32' ? process.env.USERPROFILE : process.env.HOME) || homedir();
  if (process.platform === 'win32') return process.env.LOCALAPPDATA || join(home, 'AppData', 'Local');
  if (process.platform === 'darwin') return join(home, 'Library', 'Caches');
  const xdg = process.env.XDG_CACHE_HOME;
  return xdg && xdg.startsWith('/') ? xdg : join(home, '.cache');
}

/** The directories of the data directory base (whose parent is the home),
 * without creating them. */
export function dirsOf(base: string): Dirs {
  return { home: dirname(base), base, host: hostDir(base), run: runDir(base) };
}

/** This host's directory of the data directory base: hosts/<its id>, or
 * the one this machine has there under a key of an earlier release, the
 * one written last of several (its own time or its node.log's;
 * hostentry.ts has the rule). */
export function hostDir(base: string): string {
  return resolveHostEntry(join(base, HOSTS_DIR), '', '', { stamps: ['/node.log'] }).path;
}

/** Creates d's directories, private to the user (0700), also when they
 * existed with looser permissions: the run directory holds sockets with no
 * other authentication. */
export function makeDirs(d: Dirs): void {
  for (const p of [d.base, d.host]) {
    mkdirSync(p, { recursive: true, mode: 0o700 });
    try {
      chmodSync(p, 0o700);
    } catch {
      // another user's directory, used as it is
    }
  }
  makeRun(d.run);
}

/** Strips trailing path separators so POSIX lstat(2) inspects the final
 * component itself instead of following a symlink, while preserving
 * filesystem roots ('/' and Windows drive roots like 'C:\'). */
function stripTrailingSep(dir: string): string {
  if (dir.length <= 1) return dir;
  if (process.platform === 'win32' && /^[A-Za-z]:[/\\]+$/.test(dir)) return dir.slice(0, 3);
  const stripped = dir.replace(process.platform === 'win32' ? /[/\\]+$/ : /\/+$/, '');
  return stripped || dir[0]!;
}

/** Creates the runtime directory dir, a directory of the user's alone with
 * mode 0700, and refuses one that is a link or another user's. */
export function makeRun(dir: string): void {
  const clean = stripTrailingSep(dir);
  let fi: Stats;
  try {
    fi = lstatSync(clean);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    mkdirSync(clean, { recursive: true, mode: 0o700 });
    fi = lstatSync(clean);
  }
  if (fi.isSymbolicLink() || !fi.isDirectory()) throw new Error(`${clean} is not a directory`);
  if (!ownDir(fi)) throw new Error(`${clean} is another user's`);
  if ((fi.mode & 0o777) !== 0o700) chmodSync(clean, 0o700);
}

/** Creates dir with mode 0700, refuses symlinks, non-directories, or another
 * user's directory, and tightens looser modes to 0700 off Windows. */
export async function ensurePrivateDir(dir: string, label?: string): Promise<void> {
  const clean = stripTrailingSep(dir);
  let st: Stats;
  try {
    st = await lstat(clean);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    await mkdir(clean, { recursive: true, mode: 0o700 });
    st = await lstat(clean);
  }
  if (st.isSymbolicLink() || !st.isDirectory() || !ownDir(st)) {
    throw new Fail('io', 500, `${label ?? clean} is unsafe`);
  }
  if (process.platform !== 'win32' && (st.mode & 0o777) !== 0o700) {
    await chmod(clean, 0o700);
  }
}

/** Synchronous counterpart to ensurePrivateDir. */
export function ensurePrivateDirSync(dir: string, label?: string): void {
  const clean = stripTrailingSep(dir);
  let st: Stats;
  try {
    st = lstatSync(clean);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    mkdirSync(clean, { recursive: true, mode: 0o700 });
    st = lstatSync(clean);
  }
  if (st.isSymbolicLink() || !st.isDirectory() || !ownDir(st)) {
    throw new Fail('io', 500, `${label ?? clean} is unsafe`);
  }
  if (process.platform !== 'win32' && (st.mode & 0o777) !== 0o700) {
    chmodSync(clean, 0o700);
  }
}

/** The runtime directory of the data directory base on this host: in the
 * user's runtime directory (userRuntime) a directory named after base and
 * a hash of its real path, so a namespace of another home (tests set HOME)
 * never meets it; else base/run-<hostid.id>. Every process of a namespace
 * finds the same: it depends on neither the environment nor the host's
 * name. */
export function runDir(base: string): string {
  const dir = userRuntime();
  const run = dir === null ? join(base, 'run-' + hostid.id()) : join(dir, runName(base));
  if (process.platform === 'win32' || Buffer.byteLength(run) + 1 + SOCKET_NAME_BYTES <= UNIX_PATH_BYTES) return run;
  return join('/tmp', `.${brand.SLUG}-${effectiveUid()}-${hostid.id()}-${baseHash(base).slice(0, 20)}`);
}

/** The name of base's directory in the user's runtime directory: base's
 * name without its dot and 8 hex digits of the SHA-256 of base with its
 * parent's links resolved (the parent, the home, exists before base
 * does). */
function runName(base: string): string {
  const name = basename(base);
  return (name.startsWith('.') ? name.slice(1) : name) + '-' + baseHash(base).slice(0, 8);
}

function baseHash(base: string): string {
  let real = base;
  try {
    real = join(realpathSync(dirname(base)), basename(base));
  } catch {
    real = join(dirname(base), basename(base));
  }
  return createHash('sha256').update(real).digest('hex');
}

/** Holds the users' runtime directories (systemd-logind's, elogind's):
 * tmpfs, one per host, removed when the user's last session ends unless
 * lingering, as the user's services are. */
let userRuntimeRoot = '/run/user';

/** Replaces the root of the users' runtime directories (tests); returns
 * the one before. */
export function setUserRuntimeRoot(root: string): string {
  const was = userRuntimeRoot;
  userRuntimeRoot = root;
  return was;
}

function effectiveUid(): number {
  return process.geteuid?.() ?? process.getuid!();
}

/** /run/user/<uid> when it is a directory of the user's with mode 0700;
 * null for none (always on Windows, where the agent does not run). The
 * directory is looked at rather than XDG_RUNTIME_DIR, which processes
 * started otherwise than by a login may lack. */
function userRuntime(): string | null {
  if (process.platform === 'win32') return null;
  const dir = userRuntimeRoot + '/' + effectiveUid();
  try {
    const fi = lstatSync(dir);
    if (!fi.isDirectory() || (fi.mode & 0o077) !== 0 || !ownDir(fi)) return null;
  } catch {
    return null;
  }
  return dir;
}

/** Whether fi is the user's (always on Windows). */
function ownDir(fi: Stats): boolean {
  return process.platform === 'win32' || fi.uid === effectiveUid();
}
