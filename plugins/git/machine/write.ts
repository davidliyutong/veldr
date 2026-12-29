// The Git feature's changes: each a sequence of runs of git whose argument
// vectors are built here from checked values; the first that fails ends
// the change. Paths (stage, unstage, discard) are literal pathspecs after
// "--", over several runs when there are many; revisions and names never
// start with "-" and no option is taken from the request.
import { randomBytes } from 'node:crypto';
import { close, constants, fchmod, fstat, fsync, read, write } from 'node:fs';
import { copyFile, lstat, mkdtemp, readFile, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import { Fail } from '../../../backend/shared/lib/fail.ts';
import { failFromSystemError } from '../../../backend/shared/lib/syserr.ts';
import { fileStamp } from '../../../backend/machine/sys/file-stamp.ts';
import { openNoLinks } from '../../../backend/machine/sys/fs.ts';
import type { Params, Write, WriteIndexResult, WorktreeSync } from '../protocol.ts';
import { FULL_HASH, MAX_PATHS, badParams, cleanPath, cleanPaths, literal, pathArgs, plainName } from './check.ts';
import { MAX_BLOB } from './read.ts';
import type { Repo } from './repo.ts';
import { text } from './repo.ts';
import type { Run } from './run.ts';

/** Bounds a patch or a commit message. */
export const MAX_PATCH = 4 << 20;

/** Runs a change: what git printed (at most 4000 characters). changeMs is
 * the timeout of each of its runs. */
export async function change(
  r: Repo,
  action: Write,
  p: Params,
  changeMs: number,
  runOpts?: Pick<Run, 'extraEnv' | 'pauseTimeout'>,
): Promise<{ output?: string }> {
  let out = '';
  for (const rn of await runsOf(r, action, p)) {
    const res = await r.git({ ...rn, ...runOpts, timeoutMs: rn.timeoutMs ?? changeMs });
    if (out.length < 4000) out += `${text(res.out)}\n${text(res.err)}`.trim() + '\n';
  }
  let s = out.trim();
  if (s.length > 4000) s = s.slice(0, 4000) + '…';
  return s ? { output: s } : {};
}

const paths = (ps: string[] | undefined): string[] => {
  const c = cleanPaths(ps);
  if (c.length === 0) throw badParams('no paths');
  return c;
};

const runs = (args: readonly string[], ps: readonly string[]): Run[] => pathArgs(args, ps).map((a) => ({ args: a }));

/** The runs of a change. */
export async function runsOf(r: Repo, action: Write, p: Params): Promise<Run[]> {
  switch (action) {
    case 'stage':
      if (p.all)
        // The tracked files' changes only, while untracked files are shown
        // apart; or all.
        return [{ args: p.tracked ? ['add', '--update'] : ['add', '--all'] }];
      return runs(['add', '--all'], paths(p.paths));
    case 'unstage': {
      const ps = p.all ? [] : paths(p.paths);
      if (!(await r.hasHead())) {
        // Before the first commit nothing is in HEAD to restore: the index
        // loses the paths (-f also those changed since they were staged;
        // the working tree keeps them).
        if (p.all) return [{ args: ['rm', '--cached', '-r', '-f', '-q', '--', '.'] }];
        return runs(['rm', '--cached', '-r', '-f', '-q'], ps);
      }
      if (p.all) return [{ args: ['reset', '-q', 'HEAD', '--'] }];
      return runs(['restore', '--staged'], ps);
    }
    case 'discard': {
      const tracked = cleanPaths(p.paths);
      const untracked = cleanPaths(p.untracked);
      if (tracked.length + untracked.length === 0) throw badParams('no paths');
      if (tracked.length + untracked.length > MAX_PATHS) throw badParams(`at most ${MAX_PATHS} paths`);
      // clean removes untracked files only, never a tracked one (nor an
      // untracked repository: that needs a second -f).
      return [...runs(['clean', '-f', '-q'], untracked), ...runs(['restore', '--worktree'], tracked)];
    }
  }
  return [await argv(r, action, p)];
}

/** The operations in progress an abort or continue acts on, and git's
 * command of each. */
const OPERATIONS = new Map([
  ['merge', 'merge'],
  ['rebase', 'rebase'],
  ['cherryPick', 'cherry-pick'],
  ['revert', 'revert'],
]);

const RESET_MODES = new Map([
  ['soft', '--soft'],
  ['mixed', '--mixed'],
  ['hard', '--hard'],
]);

/** HEAD, or the checked revision at. */
const atOf = (r: Repo, at: string | undefined): Promise<string> => (at ? r.rev(at) : Promise.resolve('HEAD'));

/** The run of a change without paths. */
async function argv(r: Repo, action: Write, p: Params): Promise<Run> {
  switch (action) {
    case 'applyPatch': {
      const patch = p.patch ?? '';
      if (patch === '' || Buffer.byteLength(patch) > MAX_PATCH) throw badParams(`no patch or a patch over ${MAX_PATCH} bytes`);
      return {
        args: ['apply', '--whitespace=nowarn', ...(p.cached ? ['--cached'] : []), ...(p.reverse ? ['--reverse'] : []), '-'],
        stdin: patch,
      };
    }
    case 'commit': {
      const message = p.message ?? '';
      if (Buffer.byteLength(message) > MAX_PATCH) throw badParams('message too long');
      // The message is the user's as typed: whitespace is tidied, lines
      // starting with "#" are kept (no editor added comments).
      const args = ['commit', '--cleanup=whitespace', ...(p.amend ? ['--amend'] : []), ...(p.signoff ? ['--signoff'] : [])];
      if (message.trim() === '') {
        if (!p.amend) throw new Fail('empty_message', 400, 'no commit message');
        // Amending without a message keeps the commit's own.
        return { args: [...args, '--no-edit'] };
      }
      return { args: [...args, '--file=-'], stdin: message };
    }
    case 'checkout': {
      if (p.rev) return { args: ['checkout', '--detach', await r.rev(p.rev), '--'] };
      const name = p.name ?? '';
      plainName(name);
      await r.refExists(`refs/heads/${name}`);
      return { args: ['checkout', name, '--'] };
    }
    case 'branchCreate': {
      const name = await r.newName('heads', p.name);
      const at = await atOf(r, p.at);
      return { args: p.checkout ? ['checkout', '-b', name, at, '--'] : ['branch', name, at] };
    }
    case 'branchDelete': {
      const name = p.name ?? '';
      plainName(name);
      if (p.remote) return { args: ['push', await r.remote(p.remote), '--delete', `refs/heads/${name}`] };
      await r.refExists(`refs/heads/${name}`);
      return { args: ['branch', p.force ? '-D' : '-d', name] };
    }
    case 'branchRename': {
      const name = p.name ?? '';
      plainName(name);
      await r.refExists(`refs/heads/${name}`);
      return { args: ['branch', '-m', name, await r.newName('heads', p.to)] };
    }
    case 'merge':
      return { args: ['merge', '--no-edit', ...(p.noFF ? ['--no-ff'] : []), await r.rev(p.ref)] };
    case 'rebase':
      return { args: ['rebase', await r.rev(p.onto)] };
    case 'abort':
    case 'continue': {
      const sub = OPERATIONS.get(p.op ?? '');
      if (!sub) throw badParams(`unknown operation ${JSON.stringify(p.op ?? '')}`);
      return { args: [sub, `--${action}`] };
    }
    case 'cherryPick':
    case 'revert': {
      const rev = await r.rev(p.rev);
      const args = action === 'revert' ? ['revert', '--no-edit'] : ['cherry-pick'];
      if ((p.parent ?? 0) > 0) args.push('--mainline', String(p.parent));
      return { args: [...args, rev] };
    }
    case 'reset': {
      const mode = RESET_MODES.get(p.mode ?? '');
      if (!mode) throw badParams(`unknown mode ${JSON.stringify(p.mode ?? '')}`);
      return { args: ['reset', '-q', mode, await r.rev(p.rev), '--'] };
    }
    case 'tagCreate': {
      const name = await r.newName('tags', p.name);
      const at = await atOf(r, p.at);
      const message = p.message ?? '';
      if (message.trim() !== '') {
        if (Buffer.byteLength(message) > MAX_PATCH) throw badParams('message too long');
        return { args: ['tag', '--annotate', '--file=-', name, at], stdin: message };
      }
      return { args: ['tag', name, at] };
    }
    case 'tagDelete': {
      const name = p.name ?? '';
      plainName(name);
      if (p.remote) return { args: ['push', await r.remote(p.remote), '--delete', `refs/tags/${name}`] };
      await r.refExists(`refs/tags/${name}`);
      return { args: ['tag', '-d', name] };
    }
    case 'stashPush': {
      const args = ['stash', 'push', ...(p.includeUntracked ? ['--include-untracked'] : [])];
      const m = (p.message ?? '').trim();
      if (m !== '') {
        if (m.includes('\0') || Buffer.byteLength(m) > 4096) throw badParams('bad message');
        args.push(`--message=${m}`);
      }
      return { args };
    }
    case 'stashApply':
    case 'stashPop':
    case 'stashDrop': {
      const index = p.index ?? 0;
      if (index < 0 || index > 100000) throw badParams('bad stash index');
      if (!FULL_HASH.test(p.hash ?? '')) throw badParams('no stash commit');
      // The entry is the one the UI showed: a stash pushed or dropped
      // meanwhile renumbers them.
      const entry = `stash@{${index}}`;
      const res = await r.git({ args: ['rev-parse', '-q', '--verify', entry], ok: [1, 128] });
      if (res.code !== 0 || text(res.out).trim().toLowerCase() !== (p.hash ?? '').toLowerCase())
        throw new Fail('stale', 409, `${entry} is not ${p.hash}`);
      return { args: ['stash', action.slice('stash'.length).toLowerCase(), entry] };
    }
    case 'fetch': {
      const args = ['fetch', ...(p.prune ? ['--prune'] : [])];
      if (!p.remote || p.all) return { args: [...args, '--all'] };
      return { args: [...args, await r.remote(p.remote)] };
    }
    case 'pull': {
      // As the user's configuration says (pull.rebase, pull.ff) unless asked
      // to rebase; branches that diverged without one fail with diverged.
      // From the upstream, or from a remote's branch named by its full ref.
      const args = ['pull', ...(p.rebase ? ['--rebase'] : [])];
      if (!p.remote) {
        if (p.branch) throw badParams('a branch needs a remote');
        return { args };
      }
      const remote = await r.remote(p.remote);
      if (!p.branch) return { args: [...args, remote] };
      return { args: [...args, remote, `refs/heads/${await r.newName('heads', p.branch)}`] };
    }
    case 'push': {
      const args = ['push', ...(p.forceWithLease ? ['--force-with-lease'] : [])];
      if (!p.remote) {
        if (p.branch || p.tag || p.setUpstream) throw badParams('a branch or tag needs a remote');
        return { args };
      }
      const remote = await r.remote(p.remote);
      if (p.tag) {
        plainName(p.tag);
        await r.refExists(`refs/tags/${p.tag}`);
        return { args: [...args, remote, `refs/tags/${p.tag}`] };
      }
      if (p.branch) {
        plainName(p.branch);
        await r.refExists(`refs/heads/${p.branch}`);
        return { args: [...args, ...(p.setUpstream ? ['--set-upstream'] : []), remote, `refs/heads/${p.branch}:refs/heads/${p.branch}`] };
      }
      return { args: [...args, remote] };
    }
  }
  throw badParams(`unknown action ${JSON.stringify(action)}`);
}

// ---- writeIndex ----

/** Test hooks around writeIndex's index-lock commit and worktree writeback. */
export interface WriteIndexHooks {
  /** Called while index.lock is held, after CAS check & temp index update, before rename commit. */
  beforeIndexCommit?: (info: { repo: string; path: string; indexPath: string; lockPath: string }) => void | Promise<void>;
  /** Called after worktree equality / 3-way merge check, before re-read verification and writeback. */
  beforeWorktreeWrite?: (info: { repo: string; path: string; fullPath: string }) => void | Promise<void>;
}

const MERGE_CONFLICT_CODES = Array.from({ length: 127 }, (_, i) => i + 1);
const OID_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** Formats a relative path for `git update-index --index-info` (C-quoting only when required). */
function indexInfoPath(rel: string): string {
  if (!rel.startsWith('"') && !/[\r\n]/.test(rel)) return rel;
  let out = '"';
  for (const ch of rel) {
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else out += ch;
  }
  return out + '"';
}

const readAsync = promisify(read);
const writeAsync = promisify(write);
const fstatAsync = promisify(fstat);
const fchmodAsync = promisify(fchmod);
const fsyncAsync = promisify(fsync);
const closeAsync = promisify(close);

async function closeQuietlyAsync(fd: number): Promise<void> {
  await closeAsync(fd).catch(() => {});
}

async function writeAllAsync(fd: number, buf: Buffer): Promise<void> {
  for (let off = 0; off < buf.length;) {
    const { bytesWritten } = await writeAsync(fd, buf, off, buf.length - off, off);
    if (bytesWritten <= 0) throw new Error('short write');
    off += bytesWritten;
  }
}

type WorktreeRead = { kind: 'file'; bytes: Buffer; mode: number; size: number; mtime: number } | { kind: 'missing' } | { kind: 'unsafe' };

/** Verifies that `rel` has no `.git` segment and that no intermediate directory
 * under `rootReal` is a symbolic link or non-directory. */
async function verifyNoSymlinkParents(rootReal: string, rel: string): Promise<'ok' | 'missing' | 'unsafe'> {
  const parts = rel.split('/');
  if (parts.some((s) => s === '' || s === '.' || s === '..' || s.toLowerCase() === '.git')) {
    return 'unsafe';
  }
  let cur = rootReal;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = posix.join(cur, parts[i]);
    try {
      const st = await lstat(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) return 'unsafe';
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unsafe';
    }
  }
  return 'ok';
}

/** Opens a regular worktree file without following symlinks and reads up to MAX_BLOB bytes. */
async function readWorktreeRegular(fullPath: string): Promise<WorktreeRead> {
  let fd: number;
  try {
    fd = openNoLinks(fullPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' };
    return { kind: 'unsafe' };
  }
  try {
    const st = await fstatAsync(fd);
    if (!st.isFile() || st.size > MAX_BLOB) return { kind: 'unsafe' };
    const parts: Buffer[] = [];
    let total = 0;
    const chunk = Buffer.allocUnsafe(Math.min(256 << 10, Math.max(st.size, 4096)));
    for (;;) {
      const { bytesRead } = await readAsync(fd, chunk, 0, Math.min(chunk.length, MAX_BLOB + 1 - total), total);
      if (bytesRead <= 0) break;
      parts.push(Buffer.from(chunk.subarray(0, bytesRead)));
      total += bytesRead;
      if (total > MAX_BLOB) return { kind: 'unsafe' };
    }
    return { kind: 'file', bytes: Buffer.concat(parts, total), mode: st.mode & 0o777, size: total, mtime: Math.floor(st.mtimeMs) };
  } catch {
    return { kind: 'unsafe' };
  } finally {
    await closeQuietlyAsync(fd);
  }
}

/** Atomically writes text directly into the Git index (stage 0) with CAS locking
 * under index.lock, then safely synchronizes the working tree when it has no
 * overlapping unstaged edits. */
export async function writeIndex(r: Repo, p: Params, changeMs: number, hooks?: WriteIndexHooks): Promise<WriteIndexResult> {
  const rel = cleanPath(p.path ?? '');
  if (rel.endsWith('/')) throw badParams('path must be a file');
  if (typeof p.text !== 'string') throw badParams('text is required');
  const newBytes = Buffer.from(p.text, 'utf8');
  if (newBytes.byteLength > MAX_BLOB) throw new Fail('too_large', 413, `text exceeds ${MAX_BLOB} bytes`);
  if (p.expectedOid !== undefined && p.expectedOid !== '' && !FULL_HASH.test(p.expectedOid)) {
    throw badParams('bad expectedOid');
  }
  let explicitMode: '100644' | '100755' | undefined;
  if (p.mode !== undefined) {
    if (p.mode !== '100644' && p.mode !== '100755') throw badParams('mode must be 100644 or 100755');
    explicitMode = p.mode;
  }

  // 1. Write the new blob into the object database outside the index lock, passing
  //    --path so .gitattributes clean filters / EOL rules match `git add`.
  const hashRes = await r.git({
    args: ['hash-object', '-w', '--stdin', `--path=${rel}`],
    stdin: p.text,
    timeoutMs: changeMs,
  });
  const newOid = text(hashRes.out).trim();
  if (!OID_RE.test(newOid)) throw new Fail('git_failed', 500, 'git hash-object returned no object id');

  // 2. Locate the real index path (compatible with linked worktrees and GIT_INDEX_FILE).
  const idxPathRes = await r.git({ args: ['rev-parse', '--git-path', 'index'], timeoutMs: changeMs });
  const rawIndexPath = text(idxPathRes.out).trim();
  if (!rawIndexPath) throw new Fail('git_failed', 500, 'could not locate git index');
  const unresolvedIndex = posix.isAbsolute(rawIndexPath) ? rawIndexPath : posix.resolve(r.root, rawIndexPath);
  let indexDirReal: string;
  try {
    indexDirReal = await realpath(posix.dirname(unresolvedIndex));
  } catch (e) {
    throw failFromSystemError(e, 'failed');
  }
  const realIndexPath = posix.join(indexDirReal, posix.basename(unresolvedIndex));
  const lockPath = `${realIndexPath}.lock`;

  // 3. Acquire index.lock (O_CREAT|O_EXCL) and perform CAS compare + temp-index update + rename commit.
  let lockFd: number | undefined;
  let lockAcquired = false;
  let lockCommitted = false;
  let idxTmpDir: string | undefined;
  let oldOid = '';
  let targetMode: '100644' | '100755' = explicitMode ?? '100644';

  try {
    try {
      lockFd = openNoLinks(
        lockPath,
        constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NOCTTY,
        0o666,
      );
      lockAcquired = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new Fail('index_busy', 409, 'git index is locked by another operation');
      }
      throw e;
    }

    let indexExists = false;
    let indexMode = 0o666 & ~process.umask();
    try {
      const st = await stat(realIndexPath);
      indexExists = true;
      indexMode = st.mode & 0o777;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }

    idxTmpDir = await mkdtemp(posix.join(tmpdir(), 'git-idx-'));
    const tmpIndex = posix.join(idxTmpDir, 'index');
    if (indexExists) await copyFile(realIndexPath, tmpIndex);

    // Read current stage entries from tmpIndex under the lock.
    const stageRes = await r.git({
      args: ['ls-files', '--stage', '-z', '--', literal(rel)],
      indexFile: tmpIndex,
      ok: [128],
      timeoutMs: changeMs,
    });
    let currentOid = '';
    let currentMode: string | undefined;
    if (stageRes.code === 0) {
      for (const rec of text(stageRes.out).split('\0')) {
        if (!rec) continue;
        const tab = rec.indexOf('\t');
        if (tab < 0 || rec.slice(tab + 1) !== rel) continue;
        const [entryMode, entryOid, stage] = rec.slice(0, tab).split(' ');
        if (stage === '1' || stage === '2' || stage === '3') {
          throw new Fail('conflicts', 409, 'cannot write index while path has merge conflicts');
        }
        if (stage === '0' && entryMode && OID_RE.test(entryOid ?? '')) {
          currentOid = entryOid!;
          currentMode = entryMode;
        }
      }
    }

    if (currentMode === '160000') throw badParams('cannot write index for a submodule');
    if (currentMode === '120000') throw badParams('cannot write index for a symbolic link');

    if (
      !p.force &&
      ((p.expectedOid !== undefined && currentOid.toLowerCase() !== p.expectedOid.toLowerCase()) ||
        (p.expectedMode !== undefined && p.expectedOid !== '' && p.expectedMode !== currentMode))
    ) {
      throw new Fail('index_conflict', 409, 'staged file changed since it was loaded', { detail: currentOid });
    }

    oldOid = currentOid;

    // Resolve target file mode: explicit > current index mode > HEAD mode (for staged deletion) > 100644.
    if (explicitMode) {
      targetMode = explicitMode;
    } else if (currentMode === '100755' || currentMode === '100644') {
      targetMode = currentMode;
    } else {
      const headRes = await r.git({ args: ['ls-tree', '-z', 'HEAD', '--', literal(rel)], ok: [128], timeoutMs: changeMs });
      if (headRes.code === 0) {
        for (const rec of text(headRes.out).split('\0')) {
          if (!rec) continue;
          const tab = rec.indexOf('\t');
          if (tab < 0 || rec.slice(tab + 1) !== rel) continue;
          const [headMode] = rec.slice(0, tab).split(' ');
          if (headMode === '160000') throw badParams('cannot write index for a submodule');
          if (headMode === '120000') throw badParams('cannot write index for a symbolic link');
          if (headMode === '100755') targetMode = '100755';
        }
      }
    }

    // Update tmpIndex via --index-info (avoids --cacheinfo edge cases with commas in paths).
    await r.git({
      args: ['update-index', '--index-info'],
      indexFile: tmpIndex,
      stdin: `${targetMode} blob ${newOid}\t${indexInfoPath(rel)}\n`,
      timeoutMs: changeMs,
    });

    if (hooks?.beforeIndexCommit) {
      await hooks.beforeIndexCommit({ repo: r.root, path: rel, indexPath: realIndexPath, lockPath });
    }

    const updatedIndexBytes = await readFile(tmpIndex);
    await writeAllAsync(lockFd, updatedIndexBytes);
    try {
      await fchmodAsync(lockFd, indexMode);
    } catch {
      // ignore chmod failures on restricted filesystems
    }
    await fsyncAsync(lockFd);
    const fdToClose = lockFd;
    lockFd = undefined;
    await closeQuietlyAsync(fdToClose);
    await rename(lockPath, realIndexPath);
    lockCommitted = true;
  } catch (e) {
    throw failFromSystemError(e, 'failed');
  } finally {
    if (lockFd !== undefined) await closeQuietlyAsync(lockFd);
    if (lockAcquired && !lockCommitted) {
      await unlink(lockPath).catch(() => {});
    }
    if (idxTmpDir) {
      await rm(idxTmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  // 4. Three-state safe working-tree sync (outside index.lock).
  let oldIndexBytes: Buffer = Buffer.alloc(0);
  const hadOldIndex = oldOid !== '';
  if (hadOldIndex) {
    try {
      const oldRes = await r.git({ args: ['cat-file', 'blob', oldOid], limit: MAX_BLOB + 1, timeoutMs: changeMs });
      oldIndexBytes = oldRes.out;
    } catch {
      return { oid: newOid, mode: targetMode, worktreeSync: 'index_only_changed' };
    }
  }

  let rootReal: string;
  try {
    rootReal = await realpath(r.root);
  } catch {
    return { oid: newOid, mode: targetMode, worktreeSync: 'index_only_missing' };
  }
  const parentCheck = await verifyNoSymlinkParents(rootReal, rel);
  if (parentCheck === 'missing') return { oid: newOid, mode: targetMode, worktreeSync: 'index_only_missing' };
  if (parentCheck !== 'ok') return { oid: newOid, mode: targetMode, worktreeSync: 'index_only_changed' };
  const fullPath = posix.join(rootReal, rel);
  const parentDir = posix.dirname(fullPath);
  const wt = await readWorktreeRegular(fullPath);
  if (wt.kind === 'missing') return { oid: newOid, mode: targetMode, worktreeSync: 'index_only_missing' };
  if (wt.kind !== 'file') return { oid: newOid, mode: targetMode, worktreeSync: 'index_only_changed' };

  let pendingBytes: Buffer;
  let syncKind: WorktreeSync;
  if ((hadOldIndex && wt.bytes.equals(oldIndexBytes)) || (!hadOldIndex && wt.bytes.length === 0)) {
    pendingBytes = newBytes;
    syncKind = 'synced_equal';
  } else {
    const mergeDir = await mkdtemp(posix.join(tmpdir(), 'git-merge-'));
    try {
      const wtTmp = posix.join(mergeDir, 'worktree');
      const baseTmp = posix.join(mergeDir, 'base');
      const newTmp = posix.join(mergeDir, 'new');
      await Promise.all([
        writeFile(wtTmp, wt.bytes, { mode: 0o600 }),
        writeFile(baseTmp, oldIndexBytes, { mode: 0o600 }),
        writeFile(newTmp, newBytes, { mode: 0o600 }),
      ]);
      const mergeRes = await r.git({
        args: ['merge-file', '-p', wtTmp, baseTmp, newTmp],
        ok: MERGE_CONFLICT_CODES,
        limit: MAX_BLOB + 1,
        timeoutMs: changeMs,
      });
      if (mergeRes.code !== 0) {
        return { oid: newOid, mode: targetMode, worktreeSync: 'index_only_overlap' };
      }
      pendingBytes = mergeRes.out;
      syncKind = 'synced_merged';
    } catch {
      return { oid: newOid, mode: targetMode, worktreeSync: 'index_only_overlap' };
    } finally {
      await rm(mergeDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  if (hooks?.beforeWorktreeWrite) {
    await hooks.beforeWorktreeWrite({ repo: r.root, path: rel, fullPath });
  }

  // Re-verify parent directories and worktree content right before atomic writeback.
  if ((await verifyNoSymlinkParents(rootReal, rel)) !== 'ok') {
    return { oid: newOid, mode: targetMode, worktreeSync: 'index_only_changed' };
  }
  const wtAgain = await readWorktreeRegular(fullPath);
  if (wtAgain.kind !== 'file' || !wtAgain.bytes.equals(wt.bytes)) {
    return { oid: newOid, mode: targetMode, worktreeSync: 'index_only_changed' };
  }

  const tmpWtPath = posix.join(parentDir, `.git-wt-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  let tmpFd: number | undefined;
  let wtRenamed = false;
  try {
    tmpFd = openNoLinks(
      tmpWtPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NOCTTY,
      0o600,
    );
    await writeAllAsync(tmpFd, pendingBytes);
    try {
      await fchmodAsync(tmpFd, wtAgain.mode);
    } catch {
      // ignore on filesystems that disallow fchmod
    }
    await fsyncAsync(tmpFd);
    const fdToClose = tmpFd;
    tmpFd = undefined;
    await closeQuietlyAsync(fdToClose);
    if ((await verifyNoSymlinkParents(rootReal, rel)) !== 'ok') {
      return { oid: newOid, mode: targetMode, worktreeSync: 'index_only_changed' };
    }
    await rename(tmpWtPath, fullPath);
    wtRenamed = true;
    const finalSt = await lstat(fullPath);
    return {
      oid: newOid,
      mode: targetMode,
      worktreeSync: syncKind,
      worktreeStat: { size: finalSt.size, mtime: Math.floor(finalSt.mtimeMs), stamp: fileStamp(finalSt) },
    };
  } catch {
    return { oid: newOid, mode: targetMode, worktreeSync: 'index_only_changed' };
  } finally {
    if (tmpFd !== undefined) await closeQuietlyAsync(tmpFd);
    if (!wtRenamed) {
      await unlink(tmpWtPath).catch(() => {});
    }
  }
}
