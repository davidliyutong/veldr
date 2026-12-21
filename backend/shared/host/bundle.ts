// Atomic multi-file commit with a private write-ahead commit journal and
// crash-safe roll-forward recovery.
//
// Protocol (all targets in the same directory so rename(2) is atomic):
//   1. Stage and fsync every temporary file (0600) before touching any target.
//      A staging or fsync failure (e.g. ENOSPC) leaves all targets untouched.
//   2. Acquire every target's exclusive advisory lock (lockPathFor) in
//      deterministic sorted order, verify preconditions and every target's
//      expected Sig, record each target's prior state (missing or actual disk
//      SHA-256), and publish a durable commit journal containing only
//      filenames, file IDs, and SHA-256 digests (no secrets).
//   3. Re-verify each target before publishing it. If a pre-publish check or
//      link/rename fails after an earlier target already changed, roll back
//      only already-confirmed targets still matching our published Sig (never
//      overwriting an external edit). If post-publish verification fails after
//      link/rename, skip rollback and retain the journal for recovery.
//   4. Flush the directory and unlink the journal.
//
// On restart or reload, recoverBundle() inspects any surviving journal under
// the sorted target locks:
//   - If any target is externally modified or unreadable (neither published
//     nor matching its recorded prior version), it reports a conflict without
//     touching the targets, journal or staged files.
//   - If all targets are already published, it cleans up staged files and journal.
//   - If every unpublished target still matches its prior version and its
//     staged file matches the recorded digest and file ID, it rolls forward.
//   - If no target was published and a staged file is gone, it aborts cleanly.
//   - Otherwise (partial publish with missing staged file), it reports a conflict.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { lockPathFor, LockTimeoutError, withFileLock, type FileLockOptions } from './filelock.ts';
import { openRegularSync, sameFile, type FileId } from './regular.ts';
import { createTemp, hooks, makePrivate, missing, read, sameSig, stat, write, type FileSig, type Sig } from './userfile.ts';

const JOURNAL_VERSION = 1;
const MAX_JOURNAL_BYTES = 256 << 10;
const SHA256_RE = /^[a-f0-9]{64}$/;
const UINT_RE = /^\d+$/;
const SAFE_BASENAME_RE = /^[^/\\]+$/;
const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';

/** Default minimum age before crash-leftover staged temp files are pruned (1 hour). */
export const DEFAULT_STAGED_TEMP_MAX_AGE_MS = 60 * 60 * 1000;

// Unambiguously matches createTemp() staged files for hub state files
// (.<name>.json-<12hex>, .<name>.key-<12hex>) and bundle commit journals
// (..<bundle>.commit.json-<12hex>).
const STAGED_TEMP_RE = /^\.(?:[a-z0-9][a-z0-9._-]*\.(?:json|key)|\.[a-z0-9][a-z0-9-]*\.commit\.json)-[0-9a-f]{12}$/;
const COMMIT_JOURNAL_RE = /^\.([a-z0-9][a-z0-9-]*)\.commit\.json$/;

interface BundleEntryBase {
  readonly path: string;
  readonly data: string | Uint8Array;
  readonly private?: boolean;
}

type MissingBundleEntry = BundleEntryBase & {
  readonly expected: typeof missing;
  readonly rollbackData?: never;
};

type ExistingBundleEntry = BundleEntryBase & {
  readonly expected: FileSig;
  /** Previous content to restore if a later file in the bundle fails during
   * synchronous publication. Required when expected is an existing file. */
  readonly rollbackData: string | Uint8Array;
};

export type BundleEntry = MissingBundleEntry | ExistingBundleEntry;

function isExistingEntry(entry: BundleEntry): entry is ExistingBundleEntry {
  return entry.expected.exists;
}

function checkTargetPrecondition(entry: BundleEntry, changed: () => Error): void {
  if (entry.private) {
    const existing = fs.lstatSync(entry.path, { throwIfNoEntry: false });
    if (existing && !existing.isFile()) {
      throw new Error(`${entry.path}: refusing to overwrite non-regular file`);
    }
  }
  if (!sameSig(entry.expected, stat(entry.path, { private: entry.private }))) {
    throw changed();
  }
}

export interface CommitBundleOptions {
  readonly dir: string;
  /** Stable bundle identifier (e.g. "databases", "providers"). */
  readonly bundleId: string;
  readonly entries: readonly BundleEntry[];
  readonly beforeCommit?: () => void;
  readonly changed?: () => Error;
  readonly preserveDirectoryMode?: boolean;
  readonly lock?: FileLockOptions;
  /** Called for each entry successfully rolled back after a partial publish error. */
  readonly onRollback?: (index: number, sig: Sig) => void;
}

export type BundleRecoveryResult =
  | { readonly status: 'none' }
  | { readonly status: 'committed'; readonly files: readonly string[] }
  | { readonly status: 'aborted'; readonly reason: string }
  | { readonly status: 'conflict'; readonly reason: string };

/** Raised when a multi-file publish leaves an unverified or partially rolled-back
 * state and retains the journal for restart recovery. */
export class BundleRollbackError extends Error {
  readonly causeError: unknown;
  readonly rollbackError: unknown;

  constructor(causeError: unknown, rollbackError: unknown) {
    const msg = causeError instanceof Error ? causeError.message : String(causeError);
    super(`multi-file commit failed and rollback could not restore prior state: ${msg}`);
    this.name = 'BundleRollbackError';
    this.causeError = causeError;
    this.rollbackError = rollbackError;
  }
}

type JournalPrior = { readonly kind: 'missing' } | { readonly kind: 'file'; readonly sha256: string };

interface JournalEntry {
  readonly target: string;
  readonly staged: string;
  readonly stagedDev: string;
  readonly stagedIno: string;
  readonly sha256: string;
  readonly prior: JournalPrior;
  readonly private: boolean;
}

interface CommitJournal {
  readonly version: typeof JOURNAL_VERSION;
  readonly bundle: string;
  readonly entries: readonly JournalEntry[];
}

type TargetState = 'published' | 'original' | 'foreign';
type StagedState = 'intact' | 'missing';

interface RecoveryObservation {
  readonly target: TargetState;
  readonly staged: StagedState;
}

type RecoveryPlan =
  | { readonly action: 'conflict'; readonly reason: 'foreign_target' | 'missing_staged' }
  | { readonly action: 'cleanup_committed' }
  | { readonly action: 'roll_forward' }
  | { readonly action: 'abort' };

function decideRecovery(entries: readonly RecoveryObservation[]): RecoveryPlan {
  if (entries.some((e) => e.target === 'foreign')) {
    return { action: 'conflict', reason: 'foreign_target' };
  }
  if (entries.every((e) => e.target === 'published')) {
    return { action: 'cleanup_committed' };
  }
  if (entries.every((e) => e.target === 'published' || (e.target === 'original' && e.staged === 'intact'))) {
    return { action: 'roll_forward' };
  }
  if (entries.every((e) => e.target !== 'published') && entries.some((e) => e.staged === 'missing')) {
    return { action: 'abort' };
  }
  return { action: 'conflict', reason: 'missing_staged' };
}

export function bundleJournalPath(dir: string, bundleId: string): string {
  return join(dir, `.${bundleId}.commit.json`);
}

function canonicalLockKey(lockPath: string): string {
  const abs = resolve(lockPath);
  return CASE_INSENSITIVE_FS ? abs.toLowerCase() : abs;
}

function sortDistinctLockPaths(targets: readonly string[]): string[] {
  const byKey = new Map<string, string>();
  for (const target of targets) {
    const lockPath = lockPathFor(target);
    const key = canonicalLockKey(lockPath);
    if (!byKey.has(key)) byKey.set(key, lockPath);
  }
  return [...byKey.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, lockPath]) => lockPath);
}

/** Runs fn while holding every target's exclusive commit lock in deterministic
 * sorted order. Single-file writes inside fn should pass `{ lock: false }`. */
export function withTargetLocks<T>(targets: readonly string[], fn: () => T, opts?: FileLockOptions): T {
  const locks = sortDistinctLockPaths(targets);
  const run = (index: number): T => {
    if (index >= locks.length) return fn();
    return withFileLock(locks[index]!, () => run(index + 1), opts);
  };
  return run(0);
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function toBuffer(data: string | Uint8Array): Buffer {
  return typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

function readRegularDigest(path: string, noFollow: boolean): { id: FileId; sha256: string } | null {
  const opened = openRegularSync(path, { bigint: true, noFollow });
  if (!opened) return null;
  const { fd, stat: st } = opened;
  try {
    const data = fs.readFileSync(fd);
    return { id: { dev: st.dev, ino: st.ino }, sha256: sha256Hex(data) };
  } finally {
    fs.closeSync(fd);
  }
}

function parsePrior(raw: unknown): JournalPrior | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.kind === 'missing') return { kind: 'missing' };
  if (obj.kind === 'file' && typeof obj.sha256 === 'string' && SHA256_RE.test(obj.sha256)) {
    return { kind: 'file', sha256: obj.sha256 };
  }
  return null;
}

function parseJournal(raw: unknown, bundleId: string): CommitJournal | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== JOURNAL_VERSION || obj.bundle !== bundleId || !Array.isArray(obj.entries) || obj.entries.length === 0) {
    return null;
  }
  const entries: JournalEntry[] = [];
  for (const item of obj.entries) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const e = item as Record<string, unknown>;
    const prior = parsePrior(e.prior);
    if (
      typeof e.target !== 'string' ||
      !SAFE_BASENAME_RE.test(e.target) ||
      typeof e.staged !== 'string' ||
      !SAFE_BASENAME_RE.test(e.staged) ||
      typeof e.stagedDev !== 'string' ||
      !UINT_RE.test(e.stagedDev) ||
      typeof e.stagedIno !== 'string' ||
      !UINT_RE.test(e.stagedIno) ||
      typeof e.sha256 !== 'string' ||
      !SHA256_RE.test(e.sha256) ||
      !prior ||
      typeof e.private !== 'boolean'
    ) {
      return null;
    }
    entries.push({
      target: e.target,
      staged: e.staged,
      stagedDev: e.stagedDev,
      stagedIno: e.stagedIno,
      sha256: e.sha256,
      prior,
      private: e.private,
    });
  }
  return { version: JOURNAL_VERSION, bundle: bundleId, entries };
}

type JournalRead =
  | { readonly status: 'none' }
  | { readonly status: 'ok'; readonly journalPath: string; readonly journal: CommitJournal }
  | { readonly status: 'conflict'; readonly reason: string };

function readJournal(dir: string, bundleId: string): JournalRead {
  const journalPath = bundleJournalPath(dir, bundleId);
  let opened;
  try {
    opened = openRegularSync(journalPath, { bigint: true, noFollow: true });
  } catch {
    return { status: 'conflict', reason: `${journalPath}: unsafe commit journal` };
  }
  if (!opened) return { status: 'none' };

  let journal: CommitJournal | null = null;
  try {
    if (opened.stat.size > BigInt(MAX_JOURNAL_BYTES)) {
      return { status: 'conflict', reason: `${journalPath}: oversized commit journal` };
    }
    const raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(opened.fd)));
    journal = parseJournal(raw, bundleId);
  } catch {
    journal = null;
  } finally {
    fs.closeSync(opened.fd);
  }

  if (!journal) {
    return { status: 'conflict', reason: `${journalPath}: corrupt commit journal` };
  }
  return { status: 'ok', journalPath, journal };
}

function unlinkSafe(path: string, expectedId?: FileId): void {
  try {
    const st = fs.lstatSync(path, { bigint: true });
    if (!st.isFile()) return;
    if (expectedId && !sameFile(expectedId, st)) return;
    fs.unlinkSync(path);
  } catch {
    // Already gone.
  }
}

function writeJournalDurable(dir: string, journalPath: string, journal: CommitJournal): void {
  const { fd, tmp } = createTemp(dir, `.${basename(journalPath)}-`);
  let staged: FileId | undefined;
  try {
    try {
      staged = fs.fstatSync(fd, { bigint: true });
      fs.writeFileSync(fd, JSON.stringify(journal, null, 2) + '\n');
      hooks.syncFile(fd, tmp);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, journalPath);
  } finally {
    if (staged) unlinkSafe(tmp, staged);
    else unlinkSafe(tmp);
  }
  hooks.syncDir(dir);
}

function recoverJournalLocked(dir: string, bundleId: string, journalPath: string, journal: CommitJournal): BundleRecoveryResult {
  interface EntryState extends RecoveryObservation {
    readonly spec: JournalEntry;
    readonly targetPath: string;
    readonly stagedPath: string;
    readonly stagedId?: FileId;
    readonly targetInfo: { id: FileId; sha256: string } | null;
  }

  const states: EntryState[] = [];
  for (const spec of journal.entries) {
    const targetPath = join(dir, spec.target);
    const stagedPath = join(dir, spec.staged);

    let stagedInfo: { id: FileId; sha256: string } | null = null;
    try {
      stagedInfo = readRegularDigest(stagedPath, true);
    } catch {
      stagedInfo = null;
    }
    const stagedIntact =
      stagedInfo !== null &&
      stagedInfo.sha256 === spec.sha256 &&
      stagedInfo.id.dev.toString() === spec.stagedDev &&
      stagedInfo.id.ino.toString() === spec.stagedIno;

    let targetInfo: { id: FileId; sha256: string } | null = null;
    let targetState: TargetState;
    try {
      targetInfo = readRegularDigest(targetPath, spec.private);
      if (targetInfo !== null && targetInfo.sha256 === spec.sha256) {
        targetState = 'published';
      } else if (
        (spec.prior.kind === 'missing' && targetInfo === null) ||
        (spec.prior.kind === 'file' && targetInfo !== null && targetInfo.sha256 === spec.prior.sha256)
      ) {
        targetState = 'original';
      } else {
        targetState = 'foreign';
      }
    } catch {
      targetState = 'foreign';
    }

    states.push({
      spec,
      targetPath,
      stagedPath,
      stagedId: stagedIntact ? stagedInfo!.id : undefined,
      targetInfo,
      target: targetState,
      staged: stagedIntact ? 'intact' : 'missing',
    });
  }

  const plan = decideRecovery(states);
  switch (plan.action) {
    case 'conflict':
      // Touch nothing: retain journal and all staged files for operator inspection.
      return {
        status: 'conflict',
        reason:
          plan.reason === 'foreign_target'
            ? `${bundleId}: target was externally modified or unreadable during recovery`
            : `${bundleId}: interrupted multi-file commit cannot be recovered automatically`,
      };

    case 'cleanup_committed':
      for (const s of states) {
        if (s.stagedId) unlinkSafe(s.stagedPath, s.stagedId);
      }
      unlinkSafe(journalPath);
      try {
        hooks.syncDir(dir);
      } catch {
        // Best-effort cleanup durability.
      }
      return { status: 'committed', files: states.map((s) => s.targetPath) };

    case 'roll_forward': {
      for (const s of states) {
        if (s.target === 'published') continue;
        if (s.spec.prior.kind === 'missing') {
          try {
            fs.linkSync(s.stagedPath, s.targetPath);
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
              return { status: 'conflict', reason: `${bundleId}: ${s.spec.target} appeared before roll-forward` };
            }
            throw e;
          }
          if (s.stagedId) unlinkSafe(s.stagedPath, s.stagedId);
        } else {
          let recheck: { id: FileId; sha256: string } | null = null;
          try {
            recheck = readRegularDigest(s.targetPath, s.spec.private);
          } catch {
            recheck = null;
          }
          if (!recheck || !s.targetInfo || !sameFile(s.targetInfo.id, recheck.id) || recheck.sha256 !== s.spec.prior.sha256) {
            return { status: 'conflict', reason: `${bundleId}: ${s.spec.target} changed before roll-forward` };
          }
          hooks.renameFile(s.stagedPath, s.targetPath);
        }
      }
      for (const s of states) {
        if (s.target === 'published' && s.stagedId) unlinkSafe(s.stagedPath, s.stagedId);
      }
      try {
        hooks.syncDir(dir);
      } catch {
        // Publication already completed.
      }
      unlinkSafe(journalPath);
      try {
        hooks.syncDir(dir);
      } catch {
        // Best-effort cleanup durability.
      }
      return { status: 'committed', files: states.map((s) => s.targetPath) };
    }

    case 'abort':
      for (const s of states) {
        if (s.stagedId) unlinkSafe(s.stagedPath, s.stagedId);
      }
      unlinkSafe(journalPath);
      try {
        hooks.syncDir(dir);
      } catch {
        // ignore
      }
      return { status: 'aborted', reason: `${bundleId}: incomplete staged files discarded before publication` };
  }
}

/** Recovers any interrupted commit journal for bundleId in dir.
 * Fast-path is a single lstat(ENOENT) with no lock acquisition. */
export function recoverBundle(dir: string, bundleId: string, lockOpts?: FileLockOptions): BundleRecoveryResult {
  if (!dir) return { status: 'none' };
  const journalPath = bundleJournalPath(dir, bundleId);
  if (!fs.lstatSync(journalPath, { throwIfNoEntry: false })) return { status: 'none' };

  for (let attempt = 0; attempt < 4; attempt++) {
    const initial = readJournal(dir, bundleId);
    if (initial.status !== 'ok') return initial;
    const initialTargets = initial.journal.entries.map((e) => join(dir, e.target));
    const lockedKeys = new Set(sortDistinctLockPaths(initialTargets).map(canonicalLockKey));
    const outcome = withTargetLocks(
      initialTargets,
      (): BundleRecoveryResult | 'retry' => {
        const current = readJournal(dir, bundleId);
        if (current.status !== 'ok') return current;
        const currentTargets = current.journal.entries.map((e) => join(dir, e.target));
        const allLocked = sortDistinctLockPaths(currentTargets).every((p) => lockedKeys.has(canonicalLockKey(p)));
        if (!allLocked) return 'retry';
        return recoverJournalLocked(dir, bundleId, current.journalPath, current.journal);
      },
      lockOpts,
    );
    if (outcome !== 'retry') return outcome;
  }
  return { status: 'conflict', reason: `${bundleId}: commit journal targets changed repeatedly during recovery` };
}

/** Atomically commits multiple files in dir as one bundle with cross-process
 * serialization, pre-staging of all temp files, durable roll-forward journal,
 * and safe rollback on synchronous rename failure. */
export function commitBundle(opts: CommitBundleOptions): FileSig[] {
  const { dir, bundleId, entries } = opts;
  if (entries.length === 0) return [];
  const absDir = resolve(dir);
  for (const e of entries) {
    if (resolve(dirname(e.path)) !== absDir) {
      throw new Error(`bundle ${bundleId}: ${e.path} is outside bundle directory ${dir}`);
    }
  }

  const changed = opts.changed ?? (() => new Error('file changed'));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!opts.preserveDirectoryMode) makePrivate(dir);

  type StagedPublishState =
    { readonly kind: 'staged' } | { readonly kind: 'unconfirmed' } | { readonly kind: 'confirmed'; readonly sig: FileSig };

  interface StagedItem {
    readonly entry: BundleEntry;
    readonly tmp: string;
    readonly staged: FileId;
    readonly sha256: string;
    publish: StagedPublishState;
  }

  const stagedItems: StagedItem[] = [];
  let keepStagedForJournal = false;
  const journalPath = bundleJournalPath(dir, bundleId);

  try {
    // Phase 1: stage and fsync every file before taking locks or touching any target.
    for (const entry of entries) {
      if (!fs.lstatSync(journalPath, { throwIfNoEntry: false })) {
        checkTargetPrecondition(entry, changed);
      }
      const buf = toBuffer(entry.data);
      const { fd, tmp } = createTemp(dir, '.' + basename(entry.path) + '-');
      let staged: FileId | undefined;
      try {
        try {
          staged = fs.fstatSync(fd, { bigint: true });
          fs.writeFileSync(fd, buf);
          hooks.syncFile(fd, tmp);
        } finally {
          fs.closeSync(fd);
        }
        stagedItems.push({ entry, tmp, staged, sha256: sha256Hex(buf), publish: { kind: 'staged' } });
      } catch (e) {
        unlinkSafe(tmp, staged);
        throw e;
      }
    }

    // Phase 2 & 3: serialize commit under every target's advisory lock in sorted order.
    const targets = entries.map((e) => e.path);
    const lockedKeys = new Set(sortDistinctLockPaths(targets).map(canonicalLockKey));
    return withTargetLocks(
      targets,
      () => {
        // Recover any prior interrupted journal before checking expected versions.
        if (fs.lstatSync(journalPath, { throwIfNoEntry: false })) {
          const priorJournal = readJournal(dir, bundleId);
          if (priorJournal.status === 'conflict') throw new Error(priorJournal.reason);
          if (priorJournal.status === 'ok') {
            const priorTargets = priorJournal.journal.entries.map((e) => join(dir, e.target));
            if (!sortDistinctLockPaths(priorTargets).every((p) => lockedKeys.has(canonicalLockKey(p)))) {
              throw new Error(`${bundleId}: surviving commit journal covers targets outside this bundle`);
            }
            const rec = recoverJournalLocked(dir, bundleId, priorJournal.journalPath, priorJournal.journal);
            if (rec.status === 'conflict') throw new Error(rec.reason);
          }
        }

        opts.beforeCommit?.();

        const priors: JournalPrior[] = [];
        for (const item of stagedItems) {
          if (!sameFile(item.staged, fs.lstatSync(item.tmp, { bigint: true }))) {
            throw new Error('staged file changed');
          }
          checkTargetPrecondition(item.entry, changed);
          if (!isExistingEntry(item.entry)) {
            priors.push({ kind: 'missing' });
          } else {
            const cur = read(item.entry.path, { private: item.entry.private });
            if (cur.data === null || !sameSig(item.entry.expected, cur.sig)) {
              throw changed();
            }
            priors.push({ kind: 'file', sha256: sha256Hex(cur.data) });
          }
        }

        const journal: CommitJournal = {
          version: JOURNAL_VERSION,
          bundle: bundleId,
          entries: stagedItems.map((item, idx) => ({
            target: basename(item.entry.path),
            staged: basename(item.tmp),
            stagedDev: item.staged.dev.toString(),
            stagedIno: item.staged.ino.toString(),
            sha256: item.sha256,
            prior: priors[idx]!,
            private: Boolean(item.entry.private),
          })),
        };
        writeJournalDurable(dir, journalPath, journal);

        const published: FileSig[] = [];
        try {
          for (const item of stagedItems) {
            checkTargetPrecondition(item.entry, changed);
            if (!item.entry.expected.exists) {
              try {
                fs.linkSync(item.tmp, item.entry.path);
              } catch (e) {
                if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw changed();
                throw e;
              }
              item.publish = { kind: 'unconfirmed' };
              unlinkSafe(item.tmp, item.staged);
            } else {
              hooks.renameFile(item.tmp, item.entry.path);
              item.publish = { kind: 'unconfirmed' };
            }
            const installed = stat(item.entry.path, { private: item.entry.private });
            if (!installed.exists || !sameFile(item.staged, installed)) throw changed();
            item.publish = { kind: 'confirmed', sig: installed };
            published.push(installed);
          }
        } catch (publishErr) {
          if (stagedItems.some((item) => item.publish.kind === 'unconfirmed')) {
            // The target was already linked or renamed, then post-publish
            // verification failed. Skip synchronous rollback and retain the
            // journal and remaining staged files so recovery can reconcile.
            keepStagedForJournal = true;
            throw new BundleRollbackError(publishErr, publishErr);
          }
          // Roll back only entries that we already confirmed published and that
          // still match our published Sig (never overwrite an external edit).
          let rollbackErr: unknown;
          for (let i = published.length - 1; i >= 0; i--) {
            const item = stagedItems[i]!;
            if (item.publish.kind !== 'confirmed') continue;
            const pubSig = item.publish.sig;
            try {
              const cur = stat(item.entry.path, { private: item.entry.private });
              if (!sameSig(pubSig, cur)) continue;
              if (!isExistingEntry(item.entry)) {
                fs.unlinkSync(item.entry.path);
                opts.onRollback?.(i, missing);
              } else {
                const restored = write(item.entry.path, item.entry.rollbackData, {
                  expected: pubSig,
                  private: item.entry.private,
                  preserveDirectoryMode: opts.preserveDirectoryMode,
                  lock: false,
                });
                opts.onRollback?.(i, restored);
              }
            } catch (rbErr) {
              rollbackErr ??= rbErr;
            }
          }
          if (rollbackErr) {
            // Keep journal + remaining staged files so restart recovery can
            // reconcile rather than stranding a partial state.
            keepStagedForJournal = true;
            throw new BundleRollbackError(publishErr, rollbackErr);
          }
          unlinkSafe(journalPath);
          try {
            hooks.syncDir(dir);
          } catch {
            // ignore
          }
          throw publishErr;
        }

        try {
          hooks.syncDir(dir);
        } catch {
          // Publication already succeeded.
        }
        unlinkSafe(journalPath);
        try {
          hooks.syncDir(dir);
        } catch {
          // Best-effort journal removal durability.
        }
        return published;
      },
      opts.lock,
    );
  } finally {
    if (!keepStagedForJournal) {
      for (const item of stagedItems) {
        if (item.publish.kind === 'staged') unlinkSafe(item.tmp, item.staged);
      }
    }
  }
}

export interface PruneStagedTempsOptions {
  /** Minimum age in ms before an unreferenced staged temp file is removed (default 1 hour). */
  readonly maxAgeMs?: number;
  /** Clock override (tests). */
  readonly now?: () => number;
  /** Lock options for serializing against concurrent commits (default { timeoutMs: 0 }). */
  readonly lock?: FileLockOptions;
}

function canonicalEntryName(name: string): string {
  return CASE_INSENSITIVE_FS ? name.toLowerCase() : name;
}

function eligibleStagedTempId(fullPath: string, nowMs: number, maxAgeMs: number): FileId | null {
  let st: fs.BigIntStats;
  try {
    st = fs.lstatSync(fullPath, { bigint: true });
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  if (process.platform !== 'win32') {
    if (st.uid !== BigInt(process.getuid!())) return null;
    if ((st.mode & 0o777n) !== 0o600n) return null;
  }
  const mtimeMs = Number(st.mtimeNs / 1_000_000n);
  if (nowMs - mtimeMs < maxAgeMs) return null;
  return { dev: st.dev, ino: st.ino };
}

/** Removes crash-leftover createTemp staged files in dir that unambiguously
 * match our hub state / commit journal temp naming rule, are regular files
 * owned by this user with mode 0600, are at least maxAgeMs old, and are not
 * referenced by any surviving bundle commit journal. Fails closed (deletes
 * nothing) if any surviving bundle journal is unreadable or corrupt, or if
 * another writer currently holds the directory's commit lock. */
export function pruneStagedTemps(dir: string, opts?: PruneStagedTempsOptions): string[] {
  if (!dir) return [];
  const maxAgeMs = Math.max(0, opts?.maxAgeMs ?? DEFAULT_STAGED_TEMP_MAX_AGE_MS);
  const nowMs = (opts?.now ?? Date.now)();

  let initialEntries: string[];
  try {
    initialEntries = fs.readdirSync(dir);
  } catch {
    return [];
  }

  // Fast path: do not touch the directory's commit lock if no aged candidate exists.
  const hasCandidate = initialEntries.some(
    (name) => STAGED_TEMP_RE.test(name) && eligibleStagedTempId(join(dir, name), nowMs, maxAgeMs) !== null,
  );
  if (!hasCandidate) return [];

  const lockPath = lockPathFor(join(dir, 'settings.json'));
  try {
    return withFileLock(
      lockPath,
      () => {
        let entries: string[];
        try {
          entries = fs.readdirSync(dir);
        } catch {
          return [];
        }

        const referenced = new Set<string>();
        for (const name of entries) {
          const match = COMMIT_JOURNAL_RE.exec(name);
          if (!match) continue;
          const res = readJournal(dir, match[1]!);
          if (res.status === 'conflict') {
            // Preserve all staged files when any bundle journal is unreadable/corrupt.
            return [];
          }
          if (res.status === 'ok') {
            for (const entry of res.journal.entries) referenced.add(canonicalEntryName(entry.staged));
          }
        }

        const removed: string[] = [];
        for (const name of entries) {
          if (!STAGED_TEMP_RE.test(name)) continue;
          if (referenced.has(canonicalEntryName(name))) continue;
          const full = join(dir, name);
          const id = eligibleStagedTempId(full, nowMs, maxAgeMs);
          if (!id) continue;
          try {
            const cur = fs.lstatSync(full, { bigint: true });
            if (!cur.isFile() || !sameFile(id, cur)) continue;
            fs.unlinkSync(full);
            removed.push(name);
          } catch {
            // Already removed or inaccessible.
          }
        }
        return removed.sort();
      },
      opts?.lock ?? { timeoutMs: 0 },
    );
  } catch (e) {
    if (e instanceof LockTimeoutError) return [];
    throw e;
  }
}
