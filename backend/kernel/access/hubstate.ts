// Hub-side guard for the hub's own state directory on its local machine
// (SECURITY.md): generic file routes (/api/m/local/file, /download, /list,
// /upload and /api/m/local/p/files/*), git's reads, Project Search and the
// databases' SQLite files must enforce the same permission boundary as
// provider/hub admin routes.
//
//   - The secret files (HUB_SECRET_FILES: ai-credentials.json's plaintext
//     API keys, databases-credentials.json and databases.key, hub-cloud.json's
//     Hub Cloud bearer token, hub-identity.json's Hub X25519 static private
//     key, hub-wss.json's WSS TLS private key) are never readable or writable
//     through generic file APIs at any level.
//   - Non-admin users (view, operate) cannot read, download, list, search,
//     write, upload or mutate anything inside the hub's state directory
//     (ai-credentials.json, hub-identity.json, ai-providers.json, vault.json,
//     hub-*.db*, settings.json, keybindings.json, machines.json, etc.), nor
//     download an ancestor directory (e.g. ~ or /) whose archive would sweep it up.
//   - Generic /api/m/local/upload (fs.write) cannot write into the hub's
//     state directory at any level, matching machine/guard.ts, but
//     for a new file right in the machine's upload directory (isNewUpload):
//     a node keeps it in its data directory, which a hub of its instance
//     shares on its host, and it holds uploads alone, no hub state.
//   - Checks both normalized path names (case-insensitively on darwin/win32)
//     and file/directory identities (dev:ino) after resolving symlinks
//     (including dangling symlinks) and hard links, so symlinks, relative
//     paths, "..", hard links and case variants cannot bypass the boundary.
import { lstatSync, readdirSync, readlinkSync, realpathSync, statSync, type BigIntStats } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, posix } from 'node:path';
import { userHomeDir } from '#shared/host/hostdirs.ts';
import { forbidden } from '../fail.ts';
import type { Machine } from '../machines/machine.ts';
import { atLeast, type Level } from './types.ts';

/** Files inside the hub's data directory whose contents must never be served
 * or altered via generic file routes at any authorization level. */
const HUB_SECRET_FILES: ReadonlySet<string> = new Set([
  'ai-credentials.json',
  'databases-credentials.json',
  'databases.key',
  'hub-cloud.json',
  'hub-identity.json',
  'hub-wss.json',
]);

const CASE_INSENSITIVE = process.platform === 'darwin' || process.platform === 'win32';
const MAX_SYMLINK_HOPS = 40;

type FileID = string;
const idOf = (st: BigIntStats): FileID => `${st.dev}:${st.ino}`;

function identity(p: string, follow: boolean): FileID | null {
  try {
    return idOf(follow ? statSync(p, { bigint: true }) : lstatSync(p, { bigint: true }));
  } catch {
    return null;
  }
}

function normSep(p: string): string {
  const n = normalize(p);
  if (n.length > 1 && (n.endsWith('/') || n.endsWith('\\'))) return n.replace(/[/\\]+$/, '') || n[0]!;
  return n;
}

const cmp = (p: string): string => {
  const s = normSep(p).replaceAll('\\', '/');
  return CASE_INSENSITIVE ? s.toLowerCase() : s;
};

function samePath(a: string, b: string): boolean {
  return cmp(a) === cmp(b);
}

function withinPath(p: string, dir: string): boolean {
  const cp = cmp(p);
  const cd = cmp(dir);
  if (cp === cd) return true;
  if (cd === '/') return cp.startsWith('/');
  return cp.startsWith(`${cd}/`);
}

/** Resolves symlinks in existing ancestor directories of d, preserving any
 * trailing components that do not exist yet. */
function realDir(d: string): string {
  try {
    return realpathSync(d);
  } catch {
    const parent = dirname(d);
    if (parent === d) return d;
    return join(realDir(parent), basename(d));
  }
}

/** Resolves symlinks in parent directories of p, keeping p's basename. */
function resolveNoFollow(p: string): string {
  const parent = dirname(p);
  if (parent === p) return p;
  return join(realDir(parent), basename(p));
}

/** Resolves p following all symlinks, including dangling symlinks (so a link
 * pointing to a not-yet-created file inside the hub state dir is caught).
 * Returns null if symlink resolution loops or exceeds MAX_SYMLINK_HOPS (caller
 * fails closed). */
function resolveFollow(p: string): string | null {
  try {
    return realpathSync(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ELOOP') return null;
  }
  let cur = p;
  for (let hop = 0; hop < MAX_SYMLINK_HOPS; hop++) {
    const resolved = resolveNoFollow(cur);
    let st;
    try {
      st = lstatSync(resolved);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ELOOP') return null;
      return resolved;
    }
    if (!st.isSymbolicLink()) return resolved;
    let link: string;
    try {
      link = readlinkSync(resolved);
    } catch {
      return null;
    }
    cur = isAbsolute(link) || link.startsWith('/') ? normSep(link) : normSep(join(dirname(resolved), link));
    try {
      return realpathSync(cur);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ELOOP') return null;
    }
  }
  return null;
}

/** Expands a machine path (~, ~/..., relative, or absolute) against home,
 * matching backend/machine/agent.ts expand(). */
export function expandMachinePath(raw: string, home: string): string {
  if (!raw || raw.includes('\0')) return '';
  if (raw === '~') return normSep(home);
  if (raw.startsWith('~/')) return normSep(posix.join(home, raw.slice(2)));
  if (!raw.startsWith('/') && !isAbsolute(raw)) return normSep(posix.join(home, raw));
  return normSep(raw.startsWith('/') ? posix.normalize(raw) : normalize(raw));
}

function sameDirIdentity(p: string, dirId: FileID, followLast: boolean): boolean {
  let q = p;
  for (;;) {
    if (identity(q, q !== p || followLast) === dirId) return true;
    const parent = dirname(q);
    if (parent === q) return false;
    q = parent;
  }
}

/** What the checks below know of a protected directory: read once for many
 * paths (a search's results), else per path. */
interface DirFacts {
  dir: string;
  real: string;
  id: FileID | null;
  /** The identities of dir's direct entries (hard links), read when first asked. */
  entries(): ReadonlySet<FileID>;
}

function factsOf(dir: string): DirFacts {
  let entries: Set<FileID> | undefined;
  return {
    dir,
    real: realDir(dir),
    id: identity(dir, true),
    entries() {
      if (!entries) {
        entries = new Set();
        try {
          for (const name of readdirSync(dir)) {
            const id = identity(join(dir, name), false);
            if (id !== null) entries.add(id);
          }
        } catch {
          // dir may not exist yet
        }
      }
      return entries;
    },
  };
}

/** A path as the checks compare it: its parents' links resolved, and every
 * link followed (null: a loop, which fails closed). */
interface Resolved {
  noFollow: string;
  followed: string | null;
}

const resolved = (abs: string): Resolved => ({ noFollow: resolveNoFollow(abs), followed: resolveFollow(abs) });

function reaches(r: Resolved, f: DirFacts): boolean {
  if (r.followed === null) return true; // fail closed on symlink loop
  for (const cand of [r.noFollow, r.followed]) {
    if (withinPath(cand, f.dir) || withinPath(cand, f.real)) return true;
    if (f.id !== null && sameDirIdentity(cand, f.id, cand === r.followed)) return true;
  }
  // Catch hard links outside dir that share an inode with a file inside dir.
  const targetId = identity(r.followed, true);
  return targetId !== null && f.entries().has(targetId);
}

function isSecret(r: Resolved, f: DirFacts): boolean {
  if (r.followed === null) return true;
  const targetId = identity(r.followed, true);
  for (const secret of HUB_SECRET_FILES) {
    const expected = join(f.dir, secret);
    const expectedReal = join(f.real, secret);
    if (
      samePath(r.noFollow, expected) ||
      samePath(r.noFollow, expectedReal) ||
      samePath(r.followed, expected) ||
      samePath(r.followed, expectedReal)
    ) {
      return true;
    }
    if (targetId !== null) {
      const secretId = identity(expected, true);
      if (secretId !== null && secretId === targetId) return true;
    }
  }
  return false;
}

/** Whether abs reaches dir or anything inside dir, by normalized name,
 * resolved symlink (including dangling links), directory identity (dev:ino),
 * or hard-link file identity against direct entries in dir. */
export function reachesDir(abs: string, dir: string): boolean {
  return reaches(resolved(abs), factsOf(dir));
}

/** Whether abs refers to a hub secret file (HUB_SECRET_FILES) inside dir,
 * by name, symlink target, or inode (hard link / case variant). */
export function isHubSecretFile(abs: string, dir: string): boolean {
  return isSecret(resolved(abs), factsOf(dir));
}

/** Whether abs is dir itself or an ancestor directory of dir (so archiving abs
 * would descend into dir and package its files). */
export function containsDir(abs: string, dir: string): boolean {
  const followed = resolveFollow(abs);
  if (followed === null) return true;

  const realHub = realDir(dir);
  if (withinPath(dir, followed) || withinPath(realHub, followed)) return true;

  const candId = identity(followed, true);
  if (candId !== null) {
    let q = realHub;
    for (;;) {
      if (identity(q, true) === candId) return true;
      const parent = dirname(q);
      if (parent === q) break;
      q = parent;
    }
  }
  return false;
}

/** What a request does with the paths it names, which decides the hub
 * state paths it may not reach. */
export const HubFileAction = {
  Read: 'read',
  Download: 'download',
  Write: 'write',
  Upload: 'upload',
  Mutate: 'mutate',
} as const;
export type HubFileAction = (typeof HubFileAction)[keyof typeof HubFileAction];

export interface HubFileGuardInput {
  machine: Machine;
  level: Level;
  action: HubFileAction;
  paths: readonly string[];
  /** Path to settings.json (from ctx.settings.path), if backed by disk. */
  settingsPath?: string;
  /** Additional protected directories (tests). */
  extraDataDirs?: readonly string[];
}

/** Collects the hub state directories to guard on the local machine. */
export function protectedDataDirs(machine: Machine, settingsPath = '', extraDataDirs: readonly string[] = []): string[] {
  const dirs = new Set<string>();
  if (settingsPath) dirs.add(dirname(settingsPath));
  const infoDir = machine.state().info?.data_dir;
  if (infoDir) dirs.add(infoDir);
  for (const d of extraDataDirs) if (d) dirs.add(d);
  return [...dirs];
}

function candidateHomes(machine: Machine): string[] {
  const homes = new Set<string>();
  const infoHome = machine.state().info?.home;
  if (infoHome) homes.add(infoHome);
  try {
    const h = userHomeDir();
    if (h) homes.add(h);
  } catch {
    // HOME unavailable
  }
  return [...homes];
}

/** Whether p is a symbolic link; a path that cannot be looked at counts as
 * one (fails closed), a missing one does not. */
function isLink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code !== 'ENOENT';
  }
}

/** Whether abs is a file not there yet right in the machine's upload
 * directory uploadDir (Info.upload_dir, <data_dir>/uploads on a node), where
 * the upload route puts pasted files under a name it makes
 * (features/files/names.ts uploadTarget): that directory holds uploads
 * alone, no hub state. It counts only as a directory of its own: not a
 * link, which could lead the write anywhere in the state directory, and
 * neither one of dataDirs nor a directory holding one. An entry already at
 * abs (a link, a hard link) is checked as any other path. */
function isNewUpload(abs: string, uploadDir: string, dataDirs: readonly string[]): boolean {
  if (!uploadDir || !samePath(dirname(abs), uploadDir)) return false;
  if (identity(abs, false) !== null || isLink(uploadDir)) return false;
  return !dataDirs.some((dir) => containsDir(uploadDir, dir));
}

/** Checks whether a local-machine file API request crosses the hub state
 * directory permission boundary. Returns true when denied. */
export function isLocalHubPathDenied(o: HubFileGuardInput): boolean {
  if (!o.machine.local) return false;
  const dataDirs = protectedDataDirs(o.machine, o.settingsPath, o.extraDataDirs);
  if (dataDirs.length === 0) return false;

  const homes = candidateHomes(o.machine);
  const isAdmin = atLeast(o.level, 'admin');
  const uploadDir = o.machine.state().info?.upload_dir ?? '';

  for (const raw of o.paths) {
    if (!raw) continue;
    const expanded = new Set<string>();
    if (raw.startsWith('/') || isAbsolute(raw)) {
      const p = expandMachinePath(raw, '');
      if (p) expanded.add(p);
    } else {
      for (const h of homes) {
        const p = expandMachinePath(raw, h);
        if (p) expanded.add(p);
      }
      // If no home could be determined for a relative/~ path, fail closed for non-admins.
      if (expanded.size === 0 && !isAdmin) return true;
    }

    for (const abs of expanded) {
      // ai-credentials.json is never exposed or mutated via generic file routes.
      if (dataDirs.some((dir) => isHubSecretFile(abs, dir))) return true;
      // A pasted file in the machine's upload directory writes no hub state.
      if (o.action === HubFileAction.Upload && isNewUpload(abs, uploadDir, dataDirs)) continue;
      for (const dir of dataDirs) {
        // Downloading the hub state directory itself would archive ai-credentials.json.
        if (
          o.action === HubFileAction.Download &&
          (samePath(resolveFollow(abs) ?? abs, dir) || samePath(resolveFollow(abs) ?? abs, realDir(dir)))
        ) {
          for (const secret of HUB_SECRET_FILES) {
            if (identity(join(dir, secret), true) !== null) return true;
          }
        }
        // Generic upload (fs.write) bypasses machine/guard.ts, so block
        // uploading into the hub state directory at any level.
        if (o.action === HubFileAction.Upload && reachesDir(abs, dir)) return true;
        if (!isAdmin) {
          if (reachesDir(abs, dir)) return true;
          if (o.action === HubFileAction.Download && containsDir(abs, dir)) return true;
        }
      }
    }
  }
  return false;
}

/** Throws 403 forbidden when a local-machine file API request targets a
 * protected hub state path that the caller's authorization level cannot access. */
export function assertLocalHubPathAllowed(o: HubFileGuardInput): void {
  if (isLocalHubPathDenied(o)) throw forbidden();
}

/** Who reads, and where: a guard's input without its paths and action. */
export type HubReadScope = Omit<HubFileGuardInput, 'paths' | 'action'>;

/** For the many absolute paths one answer names (a search's files): whether
 * reading each crosses the boundary, as isLocalHubPathDenied's Read does,
 * with what it knows of the protected directories read once. Undefined when
 * nothing is protected (another machine, no state directory). */
export function localHubReadDenier(o: HubReadScope): ((abs: string) => boolean) | undefined {
  if (!o.machine.local) return undefined;
  const dataDirs = protectedDataDirs(o.machine, o.settingsPath, o.extraDataDirs);
  if (dataDirs.length === 0) return undefined;
  const isAdmin = atLeast(o.level, 'admin');
  const facts = dataDirs.map(factsOf);
  return (abs) => {
    const r = resolved(expandMachinePath(abs, '') || abs);
    if (facts.some((f) => isSecret(r, f))) return true;
    return !isAdmin && facts.some((f) => reaches(r, f));
  };
}

/** A path relative to a search's directory that a glob names as it is: no
 * glob syntax (ripgrep's and the walker's), no comma (which separates
 * patterns), no control character. */
const PLAIN_REL = /^[^*?[\]{}\\,!\u0000-\u001f]+$/;

/** Anchored exclude globs (Project Search's "/path" form) that keep a search
 * of dir out of what the caller may not read: the protected directories
 * below dir, or for an administrator only their secret files, so that the
 * machine never reads them (the answer is filtered again with
 * localHubReadDenier, for hard links and case variants). Undefined when a
 * protected directory below dir has a path no glob names plainly: such a
 * search is refused, as filtering alone would still let what the machine
 * read there show in the answer (whether it stopped early). */
export function hubStateExcludes(o: HubReadScope & { dir: string }): string[] | undefined {
  if (!o.machine.local) return [];
  const dataDirs = protectedDataDirs(o.machine, o.settingsPath, o.extraDataDirs);
  if (dataDirs.length === 0) return [];
  const isAdmin = atLeast(o.level, 'admin');
  const out = new Set<string>();
  for (const home of candidateHomes(o.machine)) {
    const root = expandMachinePath(o.dir, home);
    if (!root) continue;
    for (const top of new Set([normSep(root), realDir(root)])) {
      for (const d of dataDirs) {
        for (const dir of new Set([normSep(d), realDir(d)])) {
          if (!withinPath(dir, top)) continue;
          const rel = samePath(dir, top) ? '' : dir.slice(top === '/' ? 1 : top.length + 1);
          if (rel && !PLAIN_REL.test(rel)) return undefined;
          if (isAdmin) for (const secret of HUB_SECRET_FILES) out.add(`/${rel ? `${rel}/` : ''}${secret}`);
          else if (rel) out.add(`/${rel}`);
        }
      }
    }
  }
  return [...out];
}
