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
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { capturePartition, partitionDirName, probePartition, ProfilePartitionReclaimer, type PartitionReclaimDecision } from './partition';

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
      readdirSync(partDir).some((n) => n.startsWith('.reclaim-')),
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
      rm: () => {
        const err = Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
        throw err;
      },
    });
    assert.equal(rmLocked.ok, true);
    assert.deepEqual(rmLocked.handle.removeDetailed(), { ok: false, reason: 'remove_failed' });
    assert.equal(existsSync(target), false, 'target path evacuated out of live slot');
    const staged = readdirSync(partDir).filter((n) => n.startsWith('.reclaim-'));
    assert.equal(staged.length, 1);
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
