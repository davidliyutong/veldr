// Centralized partition directory verification and Web App profile reclamation.
// Only an explicit, committed removal authorizes cleanup. Capture directory
// identity before any asynchronous check, verify it at each phase, and stage
// before deleting so a swapped or locked directory is never removed in place.
// A removal first writes a record of the identity it verified; a staging
// directory is deleted, then or at a later startup, only while it matches it.
import { randomBytes } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { HUB_DIR_PREFIX } from './origin';
import { PROFILE_DIR_PREFIX, isValidHubId, isValidProfileId } from './policy';

const HEX64_RE = /^[0-9a-f]{64}$/;
const RECLAIM_RECORD_RE = /^\.reclaim-([0-9a-f]{16})\.json$/;
const DECIMAL_RE = /^\d+$/;
const MAX_CONSUMED_RECEIPTS = 256;

export interface SweepReclaimResult {
  readonly removed: number;
  readonly failed: number;
}

export type PartitionKind = 'hub' | 'profile';

export type PartitionCaptureFailure = 'invalid_target' | 'directory_missing' | 'directory_unverified';
export type PartitionRemoveFailure = 'directory_changed' | 'remove_failed';

export type PartitionRemoveResult = { readonly ok: true } | { readonly ok: false; readonly reason: PartitionRemoveFailure };

export interface CapturedPartition {
  current(): boolean;
  remove(): boolean;
  removeDetailed(): PartitionRemoveResult;
}

export type PartitionCaptureResult =
  { readonly ok: true; readonly handle: CapturedPartition } | { readonly ok: false; readonly reason: PartitionCaptureFailure };

export interface PartitionFsOps {
  readonly lstat: typeof lstatSync;
  readonly readdir: typeof readdirSync;
  readonly readFile: typeof readFileSync;
  readonly writeFile: typeof writeFileSync;
  readonly rename: typeof renameSync;
  readonly rm: typeof rmSync;
  readonly nonce: () => string;
}

const DEFAULT_FS: PartitionFsOps = {
  lstat: lstatSync,
  readdir: readdirSync,
  readFile: readFileSync,
  writeFile: writeFileSync,
  rename: renameSync,
  rm: rmSync,
  nonce: () => randomBytes(8).toString('hex'),
};

function dirIdentity(path: string, fsOps: PartitionFsOps): string | undefined {
  try {
    const stat = fsOps.lstat(path, { bigint: true });
    if (stat.isDirectory() && stat.ino) return [stat.dev, stat.ino, stat.birthtimeNs].join('/');
  } catch {
    // Missing and unreadable paths both lack evidence for cleanup.
  }
  return undefined;
}

function probeDir(
  path: string,
  fsOps: PartitionFsOps,
): { readonly kind: 'dir'; readonly id: string } | { readonly kind: 'missing' } | { readonly kind: 'unverified' } {
  try {
    const stat = fsOps.lstat(path, { bigint: true, throwIfNoEntry: false });
    if (!stat) return { kind: 'missing' };
    if (stat.isDirectory() && stat.ino) return { kind: 'dir', id: [stat.dev, stat.ino, stat.birthtimeNs].join('/') };
    return { kind: 'unverified' };
  } catch {
    return { kind: 'unverified' };
  }
}

function hasExactEntry(parent: string, name: string, fsOps: PartitionFsOps): boolean {
  try {
    return fsOps.readdir(parent).includes(name);
  } catch {
    return false;
  }
}

/** The names one removal uses under `Partitions/`: the record of the identity
 * it verified, and the two staging directories its target passes through. */
function reclaimNames(parent: string, nonce: string) {
  return {
    record: join(parent, `.reclaim-${nonce}.json`),
    kept: join(parent, `.kept-${nonce}`),
    reclaim: join(parent, `.reclaim-${nonce}`),
  };
}

function reserveNonce(parent: string, fsOps: PartitionFsOps): string | undefined {
  for (let attempt = 0; attempt < 8; attempt++) {
    const nonce = fsOps.nonce();
    try {
      if (Object.values(reclaimNames(parent, nonce)).every((path) => !fsOps.lstat(path, { throwIfNoEntry: false }))) return nonce;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Writes the identity (device, inode and birth time, which a rename keeps) a
 * removal verified, owner-only and never over an existing file. */
function writeRecord(path: string, identity: string, fsOps: PartitionFsOps): boolean {
  const [dev, ino, birthtimeNs] = identity.split('/');
  try {
    fsOps.writeFile(path, JSON.stringify({ dev, ino, birthtimeNs }), { flag: 'wx', mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/** What a record can confirm after a restart. Device and inode alone cannot:
 * a directory created later can reuse them, so a record without a creation
 * time (a file system that reports none gives 0) confirms nothing, like one
 * that is not a regular file or cannot be read or parsed. */
type RecordedIdentity = { readonly kind: 'confirms'; readonly id: string } | { readonly kind: 'unconfirmable' };

function readRecord(path: string, fsOps: PartitionFsOps): RecordedIdentity {
  const unconfirmable = { kind: 'unconfirmable' } as const;
  try {
    if (!fsOps.lstat(path, { throwIfNoEntry: false })?.isFile()) return unconfirmable;
    const rec: unknown = JSON.parse(fsOps.readFile(path, 'utf8'));
    if (!rec || typeof rec !== 'object') return unconfirmable;
    const { dev, ino, birthtimeNs } = rec as Record<string, unknown>;
    const fields = [dev, ino, birthtimeNs];
    if (!fields.every((f) => typeof f === 'string' && DECIMAL_RE.test(f)) || BigInt(birthtimeNs as string) === 0n) return unconfirmable;
    return { kind: 'confirms', id: fields.join('/') };
  } catch {
    return unconfirmable;
  }
}

function dropRecord(path: string, fsOps: PartitionFsOps): void {
  try {
    if (fsOps.lstat(path, { throwIfNoEntry: false })?.isFile()) fsOps.rm(path, { force: true });
  } catch {
    // A record left behind is dropped by the next startup sweep.
  }
}

/** Electron's `MakePartitionName` lowercases partition names on all platforms
 * (`base::EscapePath(base::ToLowerASCII(input))`). */
export function partitionDirName(kind: PartitionKind, id: string): string | undefined {
  if (!(kind === 'hub' ? isValidHubId(id) : isValidProfileId(id))) return undefined;
  return (kind === 'hub' ? HUB_DIR_PREFIX : PROFILE_DIR_PREFIX) + id.toLowerCase();
}

/** Captures the verified on-disk identity of `<root>/Partitions/<prefix><id>`,
 * distinguishing absent directories from symlinks, case mismatches, or swapped
 * ancestors. `removeDetailed()` stages via an atomic rename in the same parent
 * directory and re-verifies the staged inode before recursive deletion. */
export function probePartition(
  root: string,
  kind: PartitionKind,
  id: string,
  fsOverrides?: Partial<PartitionFsOps>,
): PartitionCaptureResult {
  const dirName = partitionDirName(kind, id);
  if (!root || !dirName) return { ok: false, reason: 'invalid_target' };
  const fsOps: PartitionFsOps = fsOverrides ? { ...DEFAULT_FS, ...fsOverrides } : DEFAULT_FS;
  const resolvedRoot = resolve(root);
  const parent = resolve(join(resolvedRoot, 'Partitions'));
  const target = resolve(parent, dirName);
  if (!parent.startsWith(resolvedRoot + sep) || !target.startsWith(parent + sep)) {
    return { ok: false, reason: 'invalid_target' };
  }
  const rootId = dirIdentity(resolvedRoot, fsOps);
  if (!rootId) return { ok: false, reason: 'directory_unverified' };

  const parentProbe = probeDir(parent, fsOps);
  if (parentProbe.kind === 'missing') return { ok: false, reason: 'directory_missing' };
  if (parentProbe.kind === 'unverified') return { ok: false, reason: 'directory_unverified' };
  const parentId = parentProbe.id;

  const targetProbe = probeDir(target, fsOps);
  if (targetProbe.kind === 'missing') return { ok: false, reason: 'directory_missing' };
  if (targetProbe.kind === 'unverified') return { ok: false, reason: 'directory_unverified' };
  // On case-insensitive filesystems, lstat("profile-work") succeeds for
  // "profile-Work". Require the exact directory entry name before claiming it.
  if (!hasExactEntry(parent, dirName, fsOps)) return { ok: false, reason: 'directory_unverified' };
  const targetId = targetProbe.id;

  const current = () =>
    dirIdentity(resolvedRoot, fsOps) === rootId &&
    dirIdentity(parent, fsOps) === parentId &&
    hasExactEntry(parent, dirName, fsOps) &&
    dirIdentity(target, fsOps) === targetId;

  // The record lives exactly as long as the verified directory may sit under
  // its nonce: the startup sweep finishes an interrupted removal from it.
  const removeDetailed = (): PartitionRemoveResult => {
    if (!current()) return { ok: false, reason: 'directory_changed' };
    const nonce = reserveNonce(parent, fsOps);
    if (!nonce) return { ok: false, reason: 'remove_failed' };
    const staging = reclaimNames(parent, nonce);
    // A record that failed to write completely names no directory yet: the
    // startup sweep drops it.
    if (!writeRecord(staging.record, targetId, fsOps)) return { ok: false, reason: 'remove_failed' };
    try {
      fsOps.rename(target, staging.kept);
    } catch {
      dropRecord(staging.record, fsOps);
      return { ok: false, reason: current() ? 'remove_failed' : 'directory_changed' };
    }
    if (dirIdentity(staging.kept, fsOps) !== targetId) {
      // Another directory replaced `target` in the narrow window before rename.
      // Never delete it; restore it only if `target` is still unoccupied,
      // otherwise leave `.kept-<16 hex>` intact for manual inspection.
      try {
        if (!fsOps.lstat(target, { throwIfNoEntry: false })) fsOps.rename(staging.kept, target);
      } catch {
        // Leave `.kept-<16 hex>` intact for manual inspection.
      }
      dropRecord(staging.record, fsOps);
      return { ok: false, reason: 'directory_changed' };
    }
    try {
      fsOps.rename(staging.kept, staging.reclaim);
    } catch {
      return { ok: false, reason: 'remove_failed' };
    }
    // Check again right before deleting: only the directory the record names goes.
    if (dirIdentity(staging.reclaim, fsOps) !== targetId) {
      dropRecord(staging.record, fsOps);
      return { ok: false, reason: 'directory_changed' };
    }
    try {
      fsOps.rm(staging.reclaim, { recursive: true, force: false });
    } catch {
      return { ok: false, reason: 'remove_failed' };
    }
    dropRecord(staging.record, fsOps);
    return { ok: true };
  };

  return {
    ok: true,
    handle: {
      current,
      removeDetailed,
      remove: () => removeDetailed().ok,
    },
  };
}

/** Backwards-compatible handle capture shared with paired hub partitions. */
export function capturePartition(root: string, kind: PartitionKind, id: string) {
  const probed = probePartition(root, kind, id);
  if (!probed.ok) return undefined;
  return {
    current: probed.handle.current,
    remove: probed.handle.remove,
  };
}

/** Finishes interrupted removals under `<root>/Partitions/` on startup. For
 * each record `.reclaim-<16 hex>.json`, deletes `.kept-<16 hex>` and
 * `.reclaim-<16 hex>` only while they are directories with the identity it
 * names, creation time included, then the record once neither remains. Keeps
 * every directory whose record is missing, unreadable, without a creation
 * time or names another identity, and never touches other entries, symlinks,
 * or a redirected `userData`/`Partitions` tree. */
export function sweepReclaimStagingDirs(
  root: string,
  fsOverrides?: Partial<Pick<PartitionFsOps, 'lstat' | 'readdir' | 'readFile' | 'rm'>>,
): SweepReclaimResult {
  if (!root) return { removed: 0, failed: 0 };
  const fsOps: PartitionFsOps = fsOverrides ? { ...DEFAULT_FS, ...fsOverrides } : DEFAULT_FS;
  const resolvedRoot = resolve(root);
  const parent = resolve(join(resolvedRoot, 'Partitions'));
  if (!parent.startsWith(resolvedRoot + sep)) return { removed: 0, failed: 0 };
  const rootId = dirIdentity(resolvedRoot, fsOps);
  if (!rootId) return { removed: 0, failed: 0 };
  const parentProbe = probeDir(parent, fsOps);
  if (parentProbe.kind !== 'dir') return { removed: 0, failed: 0 };

  let entries: string[];
  try {
    entries = fsOps.readdir(parent) as string[];
  } catch {
    return { removed: 0, failed: 0 };
  }

  const unmoved = () => dirIdentity(resolvedRoot, fsOps) === rootId && dirIdentity(parent, fsOps) === parentProbe.id;
  let removed = 0;
  let failed = 0;
  for (const name of entries) {
    const nonce = RECLAIM_RECORD_RE.exec(name)?.[1];
    if (!nonce) continue;
    const { record, kept, reclaim } = reclaimNames(parent, nonce);
    const recorded = readRecord(record, fsOps);
    let left = false;
    for (const dir of [kept, reclaim]) {
      // Ancestors first, then the target, then delete at once.
      if (!unmoved()) return { removed, failed };
      const st = probeDir(dir, fsOps);
      if (st.kind === 'missing') continue;
      if (st.kind !== 'dir' || recorded.kind !== 'confirms' || st.id !== recorded.id) {
        left = true;
        continue;
      }
      try {
        fsOps.rm(dir, { recursive: true, force: false });
        removed++;
      } catch {
        failed++;
        left = true;
      }
    }
    if (!left && unmoved()) dropRecord(record, fsOps);
  }
  return { removed, failed };
}

// ---- Centralized Web App profile partition reclamation state machine ----

export type PartitionConfirmFailure = 'catalog_unavailable' | 'profile_active' | 'case_alias' | 'receipt_unconfirmed';

export type PartitionConfirmResult = { readonly ok: true } | { readonly ok: false; readonly reason: PartitionConfirmFailure };

export type PartitionReclaimReason =
  | 'invalid_target'
  | 'invalid_receipt'
  | 'busy'
  | 'receipt_replayed'
  | PartitionConfirmFailure
  | PartitionCaptureFailure
  | PartitionRemoveFailure
  | 'session_clear_failed';

export type PartitionReclaimOutcome = { readonly kind: 'removed' } | { readonly kind: 'retained'; readonly reason: PartitionReclaimReason };

export interface PartitionReclaimDecision {
  readonly outcome: 'removed' | PartitionReclaimReason;
  readonly count: number;
}

type CapturedPhase = {
  readonly phase: 'captured';
  readonly key: string;
  readonly profileId: string;
  readonly removalId: string;
  readonly capture: PartitionCaptureResult;
};

type ConfirmedPhase = {
  readonly phase: 'confirmed';
  readonly key: string;
  readonly profileId: string;
  readonly removalId: string;
  readonly handle: CapturedPartition;
};

type ClearingSessionPhase = {
  readonly phase: 'clearing_session';
  readonly key: string;
  readonly profileId: string;
  readonly removalId: string;
  readonly handle: CapturedPartition;
};

type RecheckingPhase = {
  readonly phase: 'rechecking';
  readonly key: string;
  readonly profileId: string;
  readonly removalId: string;
  readonly handle: CapturedPartition;
};

type RemovedPhase = {
  readonly phase: 'removed';
  readonly key: string;
  readonly profileId: string;
  readonly removalId: string;
};

type RetainedPhase = {
  readonly phase: 'retained';
  readonly key: string;
  readonly profileId: string;
  readonly removalId: string;
  readonly reason: PartitionReclaimReason;
};

export type PartitionReclaimPhase = CapturedPhase | ConfirmedPhase | ClearingSessionPhase | RecheckingPhase | RemovedPhase | RetainedPhase;

function retain(profileId: string, removalId: string, key: string, reason: PartitionReclaimReason): RetainedPhase {
  return { phase: 'retained', key, profileId, removalId, reason };
}

function beginReclaim(
  profileId: string,
  removalId: string,
  isBusy: (key: string) => boolean,
  isConsumed: (removalId: string) => boolean,
  capture: () => PartitionCaptureResult,
): CapturedPhase | RetainedPhase {
  if (!isValidProfileId(profileId)) return retain(profileId, removalId, '', 'invalid_target');
  const key = profileId.toLowerCase();
  if (typeof removalId !== 'string' || !HEX64_RE.test(removalId)) return retain(profileId, removalId, key, 'invalid_receipt');
  if (isBusy(key)) return retain(profileId, removalId, key, 'busy');
  if (isConsumed(removalId)) return retain(profileId, removalId, key, 'receipt_replayed');
  return { phase: 'captured', key, profileId, removalId, capture: capture() };
}

function confirmReclaim(
  state: CapturedPhase,
  confirm: PartitionConfirmResult,
  consumeReceipt: (removalId: string) => boolean,
  onConfirmedRemoval?: () => void,
): ConfirmedPhase | RetainedPhase {
  if (!confirm.ok) return retain(state.profileId, state.removalId, state.key, confirm.reason);
  // Consume the single-use receipt before checking or touching storage,
  // even if a missing/swapped directory or failed clear aborts cleanup.
  if (!consumeReceipt(state.removalId)) return retain(state.profileId, state.removalId, state.key, 'receipt_replayed');
  onConfirmedRemoval?.();
  if (!state.capture.ok) return retain(state.profileId, state.removalId, state.key, state.capture.reason);
  if (!state.capture.handle.current()) return retain(state.profileId, state.removalId, state.key, 'directory_changed');
  return {
    phase: 'confirmed',
    key: state.key,
    profileId: state.profileId,
    removalId: state.removalId,
    handle: state.capture.handle,
  };
}

function startSessionClear(state: ConfirmedPhase): ClearingSessionPhase {
  return {
    phase: 'clearing_session',
    key: state.key,
    profileId: state.profileId,
    removalId: state.removalId,
    handle: state.handle,
  };
}

function finishSessionClear(state: ClearingSessionPhase, cleared: boolean): RecheckingPhase | RetainedPhase {
  if (!cleared) return retain(state.profileId, state.removalId, state.key, 'session_clear_failed');
  return {
    phase: 'rechecking',
    key: state.key,
    profileId: state.profileId,
    removalId: state.removalId,
    handle: state.handle,
  };
}

function commitReclaim(state: RecheckingPhase, confirm: PartitionConfirmResult): RemovedPhase | RetainedPhase {
  if (!confirm.ok) return retain(state.profileId, state.removalId, state.key, confirm.reason);
  if (!state.handle.current()) return retain(state.profileId, state.removalId, state.key, 'directory_changed');
  const removed = state.handle.removeDetailed();
  if (!removed.ok) return retain(state.profileId, state.removalId, state.key, removed.reason);
  return { phase: 'removed', key: state.key, profileId: state.profileId, removalId: state.removalId };
}

export interface ReclaimProfilePartitionArgs {
  readonly userDataDir: string;
  readonly profileId: string;
  readonly removalId: string;
  readonly confirm: () => Promise<PartitionConfirmResult>;
  readonly onConfirmedRemoval?: () => void;
  readonly clearSession?: () => Promise<boolean | void> | boolean | void;
  readonly fsOverrides?: Partial<PartitionFsOps>;
}

/** Single authoritative coordinator for Web App profile partition reclamation
 * and per-profile clear exclusivity. Keyed by lowercased profile ID so case
 * variants sharing one Electron partition directory cannot race. */
export class ProfilePartitionReclaimer {
  private readonly active = new Map<string, 'clearing_data' | 'reclaiming'>();
  private readonly consumedReceipts = new Set<string>();
  private readonly counts = new Map<PartitionReclaimDecision['outcome'], number>();

  constructor(private readonly onDecision?: (decision: PartitionReclaimDecision) => void) {}

  /** Whether `profileId` (or any case alias) is currently being reclaimed. */
  isReclaiming(profileId: string): boolean {
    return this.active.get(profileId.toLowerCase()) === 'reclaiming';
  }

  /** Whether `profileId` (or any case alias) has an active clear or reclaim. */
  isBusy(profileId: string): boolean {
    return this.active.has(profileId.toLowerCase());
  }

  /** Serializes active-profile site-data clears against reclamation and other
   * clears for the same normalized partition key. */
  async runExclusive<T>(profileId: string, fn: () => Promise<T>, fallback: T): Promise<T> {
    if (!isValidProfileId(profileId)) return fallback;
    const key = profileId.toLowerCase();
    if (this.active.has(key)) return fallback;
    this.active.set(key, 'clearing_data');
    try {
      return await fn();
    } finally {
      if (this.active.get(key) === 'clearing_data') this.active.delete(key);
    }
  }

  async reclaim(args: ReclaimProfilePartitionArgs): Promise<PartitionReclaimOutcome> {
    const start = beginReclaim(
      args.profileId,
      args.removalId,
      (key) => this.active.has(key),
      (id) => this.consumedReceipts.has(id),
      () => probePartition(args.userDataDir, 'profile', args.profileId, args.fsOverrides),
    );
    if (start.phase === 'retained') return this.finish(start);

    this.active.set(start.key, 'reclaiming');
    try {
      const firstConfirm = await args.confirm();
      const confirmed = confirmReclaim(start, firstConfirm, (id) => this.consumeReceipt(id), args.onConfirmedRemoval);
      if (confirmed.phase === 'retained') return this.finish(confirmed);

      const clearing = startSessionClear(confirmed);
      let cleared = true;
      try {
        const res = await args.clearSession?.();
        if (res === false) cleared = false;
      } catch {
        cleared = false;
      }
      const rechecking = finishSessionClear(clearing, cleared);
      if (rechecking.phase === 'retained') return this.finish(rechecking);

      const secondConfirm = await args.confirm();
      return this.finish(commitReclaim(rechecking, secondConfirm));
    } finally {
      if (this.active.get(start.key) === 'reclaiming') this.active.delete(start.key);
    }
  }

  private consumeReceipt(removalId: string): boolean {
    if (this.consumedReceipts.has(removalId)) return false;
    this.consumedReceipts.add(removalId);
    if (this.consumedReceipts.size > MAX_CONSUMED_RECEIPTS) {
      const oldest = this.consumedReceipts.values().next().value;
      if (oldest !== undefined) this.consumedReceipts.delete(oldest);
    }
    return true;
  }

  private finish(terminal: RemovedPhase | RetainedPhase): PartitionReclaimOutcome {
    const outcome = terminal.phase === 'removed' ? 'removed' : terminal.reason;
    const count = (this.counts.get(outcome) ?? 0) + 1;
    this.counts.set(outcome, count);
    try {
      this.onDecision?.({ outcome, count });
    } catch {
      // Diagnostic observers cannot change a reclamation decision.
    }
    return terminal.phase === 'removed' ? { kind: 'removed' } : { kind: 'retained', reason: terminal.reason };
  }
}
