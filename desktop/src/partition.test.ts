// Unit & TOCTOU tests for centralized partition identity verification and
// Web App profile reclamation (desktop/src/partition.ts).
import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  capturePartition,
  partitionDirName,
  probePartition,
  ProfilePartitionReclaimer,
  sweepReclaimStagingDirs,
  type PartitionReclaimDecision,
} from './partition';

/** Reports a creation time where the file system under test has none (some
 * report 0), so that cases which expect the startup sweep to confirm a
 * directory do so on every machine; the case without one is tested apart. */
const lstatWithBirthtime = ((path: Parameters<typeof lstatSync>[0], opts?: Parameters<typeof lstatSync>[1]) => {
  const st = lstatSync(path, opts as { bigint: true });
  if (!st || typeof st.ino !== 'bigint' || st.birthtimeNs) return st;
  return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { birthtimeNs: st.ino + 1n });
}) as typeof lstatSync;

/** Writes the record a removal leaves for the directory at `dir`. */
function recordFor(partDir: string, nonce: string, dir: string) {
  const st = lstatWithBirthtime(dir, { bigint: true });
  const record = join(partDir, `.reclaim-${nonce}.json`);
  writeFileSync(record, JSON.stringify({ dev: String(st.dev), ino: String(st.ino), birthtimeNs: String(st.birthtimeNs) }));
  return record;
}

const stagingEntries = (partDir: string) => readdirSync(partDir).filter((n) => n.startsWith('.reclaim-') || n.startsWith('.kept-'));

function withTempDir(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'partition-test-'));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test(
  'probePartition lowercases profile dir names, distinguishes missing from unverified, and refuses symlinks or case mismatches',
  withTempDir((dir) => {
    assert.equal(partitionDirName('profile', 'Work_1'), 'profile-work_1');
    assert.equal(partitionDirName('hub', 'lab-1'), 'hub-lab-1');
    assert.equal(partitionDirName('profile', '../evil'), undefined);
    assert.equal(partitionDirName('hub', 'BadHub'), undefined);

    // Invalid target or empty root fails closed.
    assert.deepEqual(probePartition('', 'profile', 'work'), { ok: false, reason: 'invalid_target' });
    assert.deepEqual(probePartition(dir, 'profile', '../escape'), { ok: false, reason: 'invalid_target' });

    // Missing Partitions dir -> directory_missing.
    assert.deepEqual(probePartition(dir, 'profile', 'work'), { ok: false, reason: 'directory_missing' });

    const partDir = join(dir, 'Partitions');
    mkdirSync(partDir, { recursive: true });
    assert.deepEqual(probePartition(dir, 'profile', 'work'), { ok: false, reason: 'directory_missing' });

    // Regular file at target -> directory_unverified.
    writeFileSync(join(partDir, 'profile-file'), 'not a dir');
    assert.deepEqual(probePartition(dir, 'profile', 'file'), { ok: false, reason: 'directory_unverified' });

    // Symlink at target -> directory_unverified, outside target untouched.
    const outside = join(dir, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep'), '1');
    symlinkSync(outside, join(partDir, 'profile-link'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.deepEqual(probePartition(dir, 'profile', 'link'), { ok: false, reason: 'directory_unverified' });
    assert.equal(capturePartition(dir, 'profile', 'link'), undefined);
    assert.equal(existsSync(join(outside, 'keep')), true);

    // Zero inode (e.g., unsupported filesystem) -> directory_unverified.
    mkdirSync(join(partDir, 'profile-zero'));
    assert.deepEqual(
      probePartition(dir, 'profile', 'zero', {
        lstat: ((p: Parameters<typeof lstatSync>[0], o?: Parameters<typeof lstatSync>[1]) => {
          const st = lstatSync(p, o as { bigint: true });
          return String(p).endsWith('profile-zero') ? Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino: 0n }) : st;
        }) as typeof lstatSync,
      }),
      { ok: false, reason: 'directory_unverified' },
    );

    // Symlinked Partitions parent -> directory_unverified.
    const linkedRoot = join(dir, 'linked-root');
    mkdirSync(linkedRoot);
    symlinkSync(partDir, join(linkedRoot, 'Partitions'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.deepEqual(probePartition(linkedRoot, 'profile', 'zero'), { ok: false, reason: 'directory_unverified' });

    // Symlinked userData root -> directory_unverified.
    const rootLink = join(dir, 'root-link');
    symlinkSync(dir, rootLink, process.platform === 'win32' ? 'junction' : 'dir');
    assert.deepEqual(probePartition(rootLink, 'profile', 'zero'), { ok: false, reason: 'directory_unverified' });

    // Mixed-case directory entry on disk ("profile-Upper") must not match lowercased "profile-upper".
    mkdirSync(join(partDir, 'profile-Upper'));
    writeFileSync(join(partDir, 'profile-Upper', 'keep'), 'yes');
    const upperProbe = probePartition(dir, 'profile', 'upper');
    assert.equal(upperProbe.ok, false);
    assert.equal(existsSync(join(partDir, 'profile-Upper', 'keep')), true);

    // Lowercased Electron directory ("profile-mixed") matches mixed-case profile id "Mixed".
    mkdirSync(join(partDir, 'profile-mixed'));
    const mixed = probePartition(dir, 'profile', 'Mixed');
    assert.equal(mixed.ok, true);
    assert.equal(mixed.handle.current(), true);
    assert.deepEqual(mixed.handle.removeDetailed(), { ok: true });
    assert.equal(existsSync(join(partDir, 'profile-mixed')), false);
    // A completed removal leaves neither a staging directory nor its record.
    assert.deepEqual(stagingEntries(partDir), []);
  }),
);

test(
  'atomic stage-and-delete rolls back a directory swapped right before rename and reports lock errors without partial deletion',
  withTempDir((dir) => {
    const partDir = join(dir, 'Partitions');
    const target = join(partDir, 'profile-race');
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'old'), 'old');

    // 1. TOCTOU swap right between current() and renameSync():
    //    the replacement dir is moved back to target and NEVER deleted.
    const replacementBackup = join(dir, 'swapped-old');
    const probed = probePartition(dir, 'profile', 'race', {
      rename: (src, dst) => {
        if (String(src) === target) {
          renameSync(target, replacementBackup);
          mkdirSync(target);
          writeFileSync(join(target, 'sentinel'), 'replacement');
        }
        renameSync(src, dst);
      },
    });
    assert.equal(probed.ok, true);
    assert.deepEqual(probed.handle.removeDetailed(), { ok: false, reason: 'directory_changed' });
    assert.equal(readFileSync(join(target, 'sentinel'), 'utf8'), 'replacement');
    assert.equal(
      readdirSync(partDir).some((n) => n.startsWith('.reclaim-') || n.startsWith('.kept-')),
      false,
      'rolled back staged replacement',
    );

    // 2. Simulated Windows file lock (EBUSY) on renameSync leaves target intact with zero partial deletion.
    const locked = probePartition(dir, 'profile', 'race', {
      rename: () => {
        const err = Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
        throw err;
      },
    });
    assert.equal(locked.ok, true);
    assert.deepEqual(locked.handle.removeDetailed(), { ok: false, reason: 'remove_failed' });
    assert.equal(readFileSync(join(target, 'sentinel'), 'utf8'), 'replacement');

    // 3. Simulated rm failure after staging returns remove_failed (never claims removed),
    //    while the live target path has been evacuated.
    const rmLocked = probePartition(dir, 'profile', 'race', {
      lstat: lstatWithBirthtime,
      rm: () => {
        const err = Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
        throw err;
      },
    });
    assert.equal(rmLocked.ok, true);
    assert.deepEqual(rmLocked.handle.removeDetailed(), { ok: false, reason: 'remove_failed' });
    assert.equal(existsSync(target), false, 'target path evacuated out of live slot');
    const staged = readdirSync(partDir).filter((n) => /^\.reclaim-[0-9a-f]{16}$/.test(n));
    assert.equal(staged.length, 1);
    assert.equal(existsSync(join(partDir, `${staged[0]}.json`)), true, 'the record outlives a failed deletion');

    // 4. TOCTOU swap when `target` is immediately re-occupied after rename:
    //    the replaced dir is moved to `.kept-<16 hex>` (never `.reclaim-*`)
    //    and survives subsequent startup `sweepReclaimStagingDirs`.
    const occupiedTarget = join(partDir, 'profile-occupied');
    mkdirSync(occupiedTarget, { recursive: true });
    writeFileSync(join(occupiedTarget, 'old'), 'old');
    const occupiedBackup = join(dir, 'occupied-old');
    const occupiedProbe = probePartition(dir, 'profile', 'occupied', {
      nonce: () => '0123456789abcdef',
      rename: (src, dst) => {
        if (String(src) === occupiedTarget) {
          renameSync(occupiedTarget, occupiedBackup);
          mkdirSync(occupiedTarget);
          writeFileSync(join(occupiedTarget, 'sentinel'), 'replaced-first');
          renameSync(src, dst);
          mkdirSync(occupiedTarget);
          writeFileSync(join(occupiedTarget, 'sentinel'), 'occupant-second');
          return;
        }
        renameSync(src, dst);
      },
    });
    assert.equal(occupiedProbe.ok, true);
    assert.deepEqual(occupiedProbe.handle.removeDetailed(), { ok: false, reason: 'directory_changed' });
    assert.equal(readFileSync(join(occupiedTarget, 'sentinel'), 'utf8'), 'occupant-second');
    const keptDirs = readdirSync(partDir).filter((n) => n.startsWith('.kept-'));
    assert.deepEqual(keptDirs, ['.kept-0123456789abcdef']);
    assert.equal(readFileSync(join(partDir, keptDirs[0], 'sentinel'), 'utf8'), 'replaced-first');
    assert.equal(existsSync(join(partDir, '.reclaim-0123456789abcdef')), false);
    // Running startup sweep removes the earlier lock-failed `.reclaim-*` dir (case 3),
    // while preserving the `.kept-<16 hex>` replaced directory intact.
    assert.deepEqual(sweepReclaimStagingDirs(dir, { lstat: lstatWithBirthtime }), { removed: 1, failed: 0 });
    assert.equal(readFileSync(join(partDir, keptDirs[0], 'sentinel'), 'utf8'), 'replaced-first');

    // 5. TOCTOU swap when EVERY subsequent rename fails after the initial staging rename:
    //    because staging uses `.kept-<16 hex>` first, the replaced dir never bears a
    //    `.reclaim-*` name and startup `sweepReclaimStagingDirs` can never delete it.
    const allFailTarget = join(partDir, 'profile-allfail');
    mkdirSync(allFailTarget, { recursive: true });
    writeFileSync(join(allFailTarget, 'old'), 'old');
    const allFailBackup = join(dir, 'allfail-old');
    const allFailProbe = probePartition(dir, 'profile', 'allfail', {
      nonce: () => 'fedcba9876543210',
      rename: (src, dst) => {
        if (String(src) === allFailTarget) {
          renameSync(allFailTarget, allFailBackup);
          mkdirSync(allFailTarget);
          writeFileSync(join(allFailTarget, 'sentinel'), 'never-sweep-me');
          renameSync(src, dst);
          return;
        }
        throw Object.assign(new Error('EBUSY: rename failed'), { code: 'EBUSY' });
      },
    });
    assert.equal(allFailProbe.ok, true);
    assert.deepEqual(allFailProbe.handle.removeDetailed(), { ok: false, reason: 'directory_changed' });
    assert.equal(
      readdirSync(partDir).some((n) => n.startsWith('.reclaim-')),
      false,
      'unverified replacement must never bear a .reclaim-* name',
    );
    const preserved = join(partDir, '.kept-fedcba9876543210');
    assert.equal(readFileSync(join(preserved, 'sentinel'), 'utf8'), 'never-sweep-me');
    assert.deepEqual(sweepReclaimStagingDirs(dir), { removed: 0, failed: 0 });
    assert.equal(readFileSync(join(preserved, 'sentinel'), 'utf8'), 'never-sweep-me');
  }),
);

test(
  'an interrupted removal is finished from its record at startup, and a directory replaced before deletion or matched only by device and inode is kept',
  withTempDir((dir) => {
    const partDir = join(dir, 'Partitions');

    // 1. The second rename fails (or the app stops before it): the verified
    //    directory waits under `.kept-<16 hex>` with its owner-only record,
    //    and the next startup sweep removes both.
    const target = join(partDir, 'profile-interrupted');
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'data'), 'old');
    const interrupted = probePartition(dir, 'profile', 'interrupted', {
      lstat: lstatWithBirthtime,
      nonce: () => '1111111111111111',
      rename: (src, dst) => {
        if (String(dst).endsWith('.reclaim-1111111111111111')) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
        renameSync(src, dst);
      },
    });
    assert.equal(interrupted.ok, true);
    assert.deepEqual(interrupted.handle.removeDetailed(), { ok: false, reason: 'remove_failed' });
    const kept = join(partDir, '.kept-1111111111111111');
    const record = join(partDir, '.reclaim-1111111111111111.json');
    assert.equal(readFileSync(join(kept, 'data'), 'utf8'), 'old');
    if (process.platform !== 'win32') assert.equal(statSync(record).mode & 0o777, 0o600);
    assert.deepEqual(sweepReclaimStagingDirs(dir, { lstat: lstatWithBirthtime }), { removed: 1, failed: 0 });
    assert.deepEqual(stagingEntries(partDir), []);

    // 2. Another directory takes `.kept-<16 hex>` before the second rename:
    //    the check right before deletion keeps it, and so does the sweep.
    const swapped = join(partDir, 'profile-swapped');
    mkdirSync(swapped);
    const keptSwap = join(partDir, '.kept-2222222222222222');
    const moved = join(dir, 'moved-original');
    const replaced = probePartition(dir, 'profile', 'swapped', {
      lstat: lstatWithBirthtime,
      nonce: () => '2222222222222222',
      rename: (src, dst) => {
        if (String(src) === keptSwap) {
          renameSync(keptSwap, moved);
          mkdirSync(keptSwap);
          writeFileSync(join(keptSwap, 'sentinel'), 'replacement');
        }
        renameSync(src, dst);
      },
    });
    assert.equal(replaced.ok, true);
    assert.deepEqual(replaced.handle.removeDetailed(), { ok: false, reason: 'directory_changed' });
    const reclaimSwap = join(partDir, '.reclaim-2222222222222222');
    assert.equal(readFileSync(join(reclaimSwap, 'sentinel'), 'utf8'), 'replacement');
    assert.deepEqual(sweepReclaimStagingDirs(dir, { lstat: lstatWithBirthtime }), { removed: 0, failed: 0 });
    assert.equal(readFileSync(join(reclaimSwap, 'sentinel'), 'utf8'), 'replacement');
    assert.equal(existsSync(moved), true);

    // 3. A staging directory replaced while the app was not running no longer
    //    matches its record: the sweep keeps both.
    const later = join(partDir, 'profile-later');
    mkdirSync(later);
    const laterProbe = probePartition(dir, 'profile', 'later', {
      lstat: lstatWithBirthtime,
      nonce: () => '3333333333333333',
      rename: (src, dst) => {
        if (String(dst).endsWith('.reclaim-3333333333333333')) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
        renameSync(src, dst);
      },
    });
    assert.equal(laterProbe.ok, true);
    assert.deepEqual(laterProbe.handle.removeDetailed(), { ok: false, reason: 'remove_failed' });
    const keptLater = join(partDir, '.kept-3333333333333333');
    renameSync(keptLater, join(dir, 'later-original'));
    mkdirSync(keptLater);
    writeFileSync(join(keptLater, 'sentinel'), 'replaced-offline');
    assert.deepEqual(sweepReclaimStagingDirs(dir, { lstat: lstatWithBirthtime }), { removed: 0, failed: 0 });
    assert.equal(readFileSync(join(keptLater, 'sentinel'), 'utf8'), 'replaced-offline');
    assert.equal(existsSync(join(partDir, '.reclaim-3333333333333333.json')), true);

    // 4. Without a creation time (birthtimeNs 0) only device and inode remain, which a
    //    directory created after a restart can reuse: the sweep keeps it and its record.
    const weak = join(partDir, '.kept-4444444444444444');
    mkdirSync(weak);
    writeFileSync(join(weak, 'sentinel'), 'reused-inode');
    const st = lstatSync(weak, { bigint: true });
    const weakRecord = join(partDir, '.reclaim-4444444444444444.json');
    writeFileSync(weakRecord, JSON.stringify({ dev: String(st.dev), ino: String(st.ino), birthtimeNs: '0' }));
    const noBirthtime = ((p: Parameters<typeof lstatSync>[0], o?: Parameters<typeof lstatSync>[1]) => {
      const real = lstatSync(p, o as { bigint: true });
      return String(p) === weak ? Object.assign(Object.create(Object.getPrototypeOf(real)), real, { birthtimeNs: 0n }) : real;
    }) as typeof lstatSync;
    assert.deepEqual(sweepReclaimStagingDirs(dir, { lstat: noBirthtime }), { removed: 0, failed: 0 });
    assert.equal(readFileSync(join(weak, 'sentinel'), 'utf8'), 'reused-inode');
    assert.equal(existsSync(weakRecord), true);
  }),
);

test(
  'ProfilePartitionReclaimer enforces state transitions, multi-receipt replay protection, case-alias exclusion, and privacy-safe decisions',
  withTempDir(async (dir) => {
    const partDir = join(dir, 'Partitions');
    const decisions: PartitionReclaimDecision[] = [];
    const reclaimer = new ProfilePartitionReclaimer((d) => {
      decisions.push(d);
      // Observer throws must never disrupt reclamation.
      if (d.outcome === 'invalid_receipt') throw new Error('observer-boom');
    });

    const r1 = '1'.repeat(64);
    const r2 = '2'.repeat(64);
    const r3 = '3'.repeat(64);
    const r4 = '4'.repeat(64);

    // Invalid receipt rejected before any work.
    assert.deepEqual(
      await reclaimer.reclaim({
        userDataDir: dir,
        profileId: 'sensitive-work',
        removalId: 'not-hex',
        confirm: async () => ({ ok: true }),
      }),
      { kind: 'retained', reason: 'invalid_receipt' },
    );

    // Successful removal for 'work' with r1, then 'personal' with r2 -> r1 stays consumed!
    mkdirSync(join(partDir, 'profile-work'), { recursive: true });
    mkdirSync(join(partDir, 'profile-personal'), { recursive: true });
    assert.deepEqual(
      await reclaimer.reclaim({
        userDataDir: dir,
        profileId: 'work',
        removalId: r1,
        confirm: async () => ({ ok: true }),
      }),
      { kind: 'removed' },
    );
    assert.deepEqual(
      await reclaimer.reclaim({
        userDataDir: dir,
        profileId: 'personal',
        removalId: r2,
        confirm: async () => ({ ok: true }),
      }),
      { kind: 'removed' },
    );
    mkdirSync(join(partDir, 'profile-work'), { recursive: true });
    writeFileSync(join(partDir, 'profile-work', 'sentinel'), 'keep');
    assert.deepEqual(
      await reclaimer.reclaim({
        userDataDir: dir,
        profileId: 'work',
        removalId: r1,
        confirm: async () => ({ ok: true }),
      }),
      { kind: 'retained', reason: 'receipt_replayed' },
    );
    assert.equal(existsSync(join(partDir, 'profile-work', 'sentinel')), true);

    // clearSession failure (returning false or throwing) retains directory and consumes receipt.
    assert.deepEqual(
      await reclaimer.reclaim({
        userDataDir: dir,
        profileId: 'work',
        removalId: r3,
        confirm: async () => ({ ok: true }),
        clearSession: async () => false,
      }),
      { kind: 'retained', reason: 'session_clear_failed' },
    );
    assert.equal(existsSync(join(partDir, 'profile-work', 'sentinel')), true);
    assert.deepEqual(
      await reclaimer.reclaim({
        userDataDir: dir,
        profileId: 'work',
        removalId: r3,
        confirm: async () => ({ ok: true }),
      }),
      { kind: 'retained', reason: 'receipt_replayed' },
    );

    // Case-alias concurrency: while 'work' is reclaiming, 'Work' is busy and runExclusive('Work') is refused.
    const { promise: hold, resolve: release } = Promise.withResolvers<void>();
    const { promise: entered, resolve: markEntered } = Promise.withResolvers<void>();
    const inflight = reclaimer.reclaim({
      userDataDir: dir,
      profileId: 'work',
      removalId: r4,
      confirm: async () => ({ ok: true }),
      clearSession: async () => {
        markEntered();
        await hold;
        throw new Error('sensitive-path-error');
      },
    });
    await entered;
    assert.equal(reclaimer.isReclaiming('Work'), true);
    assert.equal(reclaimer.isBusy('WORK'), true);
    assert.deepEqual(
      await reclaimer.reclaim({
        userDataDir: dir,
        profileId: 'Work',
        removalId: '5'.repeat(64),
        confirm: async () => ({ ok: true }),
      }),
      { kind: 'retained', reason: 'busy' },
    );
    assert.equal(await reclaimer.runExclusive('Work', async () => true, false), false);
    release();
    assert.deepEqual(await inflight, { kind: 'retained', reason: 'session_clear_failed' });
    assert.equal(reclaimer.isBusy('work'), false);
    assert.equal(existsSync(join(partDir, 'profile-work', 'sentinel')), true);

    // Missing directory still consumes receipt and calls onConfirmedRemoval, without calling clearSession.
    let confirmedCalls = 0;
    let clearCalls = 0;
    const r6 = '6'.repeat(64);
    assert.deepEqual(
      await reclaimer.reclaim({
        userDataDir: dir,
        profileId: 'ghost',
        removalId: r6,
        confirm: async () => ({ ok: true }),
        onConfirmedRemoval: () => {
          confirmedCalls++;
        },
        clearSession: () => {
          clearCalls++;
        },
      }),
      { kind: 'retained', reason: 'directory_missing' },
    );
    assert.equal(confirmedCalls, 1);
    assert.equal(clearCalls, 0);
    // Replay after missing directory is still blocked!
    mkdirSync(join(partDir, 'profile-ghost'), { recursive: true });
    assert.deepEqual(
      await reclaimer.reclaim({
        userDataDir: dir,
        profileId: 'ghost',
        removalId: r6,
        confirm: async () => ({ ok: true }),
      }),
      { kind: 'retained', reason: 'receipt_replayed' },
    );
    assert.equal(existsSync(join(partDir, 'profile-ghost')), true);

    // Privacy check: decisions never leak profile IDs, paths, or error text.
    const serialized = JSON.stringify(decisions);
    assert.doesNotMatch(serialized, /sensitive|partition-test|profile-work|observer-boom/);
  }),
);

test(
  'sweepReclaimStagingDirs deletes only staging directories a readable record names, then the record, and preserves all others',
  withTempDir((dir) => {
    // Missing Partitions dir or empty root is a safe no-op.
    assert.deepEqual(sweepReclaimStagingDirs(''), { removed: 0, failed: 0 });
    assert.deepEqual(sweepReclaimStagingDirs(dir), { removed: 0, failed: 0 });

    const partDir = join(dir, 'Partitions');
    mkdirSync(partDir, { recursive: true });

    // Staging directories (with nested content) whose record names them are removed with the record.
    const reclaim = join(partDir, '.reclaim-0123456789abcdef');
    mkdirSync(join(reclaim, 'nested'), { recursive: true });
    writeFileSync(join(reclaim, 'nested', 'file'), 'stale');
    const reclaimRecord = recordFor(partDir, '0123456789abcdef', reclaim);
    const kept = join(partDir, '.kept-fedcba9876543210');
    mkdirSync(kept);
    const keptRecord = recordFor(partDir, 'fedcba9876543210', kept);
    // A record left before its first rename names no directory: dropped.
    const orphan = join(partDir, '.reclaim-9999999999999999.json');
    writeFileSync(orphan, '{"dev":"1"');

    // Staging directories without a record, or whose record names another
    // directory, cannot be read, or is not a regular file, are kept with it.
    const preservedDirs = [
      'profile-work',
      'hub-lab',
      '.reclaim-1234567890abcdef', // no record
      '.kept-1234567890abcdef', // no record
      '.kept-aaaaaaaaaaaaaaaa', // record names another directory
      '.reclaim-cccccccccccccccc', // unparseable record
      '.reclaim-dddddddddddddddd', // record that is a directory
      '.reclaim-0123456789abcde', // 15 hex chars
      '.reclaim-ABCDEF0123456789', // uppercase hex
    ];
    for (const name of preservedDirs) {
      mkdirSync(join(partDir, name));
      writeFileSync(join(partDir, name, 'keep'), name);
    }
    const mismatched = recordFor(partDir, 'aaaaaaaaaaaaaaaa', join(partDir, 'profile-work'));
    const garbled = join(partDir, '.reclaim-cccccccccccccccc.json');
    writeFileSync(garbled, 'not json');
    mkdirSync(join(partDir, '.reclaim-dddddddddddddddd.json'));
    const upper = recordFor(partDir, 'ABCDEF0123456789', join(partDir, '.reclaim-ABCDEF0123456789'));

    // A regular file and a symlink with a staging name are never removed, even when a record names them.
    const matchingFile = join(partDir, '.reclaim-eeeeeeeeeeeeeeee');
    writeFileSync(matchingFile, 'regular-file');
    const fileRecord = recordFor(partDir, 'eeeeeeeeeeeeeeee', partDir);
    const outside = join(dir, 'outside-target');
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep'), 'outside');
    const matchingLink = join(partDir, '.reclaim-bbbbbbbbbbbbbbbb');
    symlinkSync(outside, matchingLink, process.platform === 'win32' ? 'junction' : 'dir');
    const linkRecord = recordFor(partDir, 'bbbbbbbbbbbbbbbb', outside);

    assert.deepEqual(sweepReclaimStagingDirs(dir, { lstat: lstatWithBirthtime }), { removed: 2, failed: 0 });
    for (const gone of [reclaim, reclaimRecord, kept, keptRecord, orphan]) assert.equal(existsSync(gone), false, gone);
    for (const name of preservedDirs) {
      assert.equal(readFileSync(join(partDir, name, 'keep'), 'utf8'), name, name);
    }
    for (const record of [mismatched, garbled, upper, fileRecord, linkRecord]) assert.equal(existsSync(record), true, record);
    assert.equal(lstatSync(join(partDir, '.reclaim-dddddddddddddddd.json')).isDirectory(), true);
    assert.equal(readFileSync(matchingFile, 'utf8'), 'regular-file');
    assert.equal(lstatSync(matchingLink).isSymbolicLink(), true);
    assert.equal(readFileSync(join(outside, 'keep'), 'utf8'), 'outside');

    // A record that cannot be read keeps its directory.
    const unreadable = join(partDir, '.reclaim-5555555555555555');
    mkdirSync(unreadable);
    const unreadableRecord = recordFor(partDir, '5555555555555555', unreadable);
    assert.deepEqual(
      sweepReclaimStagingDirs(dir, {
        lstat: lstatWithBirthtime,
        readFile: ((path: string, encoding: BufferEncoding) => {
          if (path === unreadableRecord) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
          return readFileSync(path, encoding);
        }) as typeof readFileSync,
      }),
      { removed: 0, failed: 0 },
    );
    assert.equal(existsSync(unreadable), true);
    assert.equal(existsSync(unreadableRecord), true);

    // Symlinked Partitions parent or userData root refuses to sweep.
    const linkedRoot = join(dir, 'linked-root');
    mkdirSync(linkedRoot);
    symlinkSync(partDir, join(linkedRoot, 'Partitions'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.deepEqual(sweepReclaimStagingDirs(linkedRoot), { removed: 0, failed: 0 });
    assert.equal(existsSync(unreadable), true);
    const rootLink = join(dir, 'root-link');
    symlinkSync(dir, rootLink, process.platform === 'win32' ? 'junction' : 'dir');
    assert.deepEqual(sweepReclaimStagingDirs(rootLink), { removed: 0, failed: 0 });
    assert.equal(existsSync(unreadable), true);

    // One locked staging dir failing rm keeps its record and does not stop the others.
    const other = join(partDir, '.reclaim-2222222222222222');
    mkdirSync(other);
    const otherRecord = recordFor(partDir, '2222222222222222', other);
    const res = sweepReclaimStagingDirs(dir, {
      lstat: lstatWithBirthtime,
      rm: (target, opts) => {
        if (String(target) === unreadable) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
        rmSync(target, opts);
      },
    });
    assert.deepEqual(res, { removed: 1, failed: 1 });
    assert.equal(existsSync(unreadable), true);
    assert.equal(existsSync(unreadableRecord), true);
    assert.equal(existsSync(other), false);
    assert.equal(existsSync(otherRecord), false);
  }),
);
