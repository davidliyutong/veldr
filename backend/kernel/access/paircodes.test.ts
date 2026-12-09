// One-time pairing codes (paircodes.ts, Access's pair code API) on a clock
// the tests move: their form, the cap and replacement, single use and the
// key binding, expiry, the attempt limits that burn codes, approval races
// and the owner user created on approval.
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { generateX25519KeyPair } from '#shared/proto/hublink/crypto.ts';
import {
  keyFingerprint,
  normalizePairingCode,
  PAIR_CODE_LENGTH,
  PAIRING_CODE_ALPHABET,
  PairingErrorCode,
} from '#shared/proto/hublink/pairing.ts';
import { Access, DEFAULT_GRANTS, type ApprovedPairDevice } from './index.ts';
import { PairCodeFail, PairCodes, type ClaimPairCodeInput } from './paircodes.ts';
import {
  MAX_LIVE_PAIR_CODES,
  MAX_PAIR_CODE_FAILURES_PER_HUB,
  MAX_PAIR_CODE_FAILURES_PER_REMOTE,
  PAIR_CODE_APPROVAL_MS,
  PAIR_CODE_FAILURE_WINDOW_MS,
  PAIR_CODE_TTL_MS,
} from './types.ts';

const T0 = 1_800_000_000_000;

function codes() {
  const clock = { now: T0 };
  let emitted = 0;
  const pc = new PairCodes(
    () => clock.now,
    () => void emitted++,
  );
  return { pc, clock, emitted: () => emitted };
}

const keyHex = () => Buffer.from(generateX25519KeyPair().publicKey).toString('hex');

const claimOf = (code: string, pubkey: string, o: Partial<ClaimPairCodeInput> = {}): ClaimPairCodeInput => ({
  code,
  pubkey,
  deviceName: 'Phone',
  deviceClass: 'mobile',
  transport: 'wss',
  remote: '192.0.2.7:50000',
  limitKey: '192.0.2.7',
  ...o,
});

/** The code a refused claim answers with, and its audit report. */
function refusal(fn: () => unknown): { code: string; audit?: boolean; suppressed?: number; burned?: number } {
  try {
    fn();
  } catch (e) {
    const f = e as PairCodeFail;
    return { code: f.code, ...(f instanceof PairCodeFail ? f.report : {}) };
  }
  throw new Error('the claim was not refused');
}

describe('issuing pairing codes', () => {
  test('a code is 10 characters of Crockford base32; only its hash is kept', () => {
    const { pc } = codes();
    for (let i = 0; i < 4; i++) {
      const { view, secret } = pc.issue({ user: 'owner', deviceClass: 'mobile', issuer: `admin-${i}` });
      expect(secret).toMatch(/^[0-9A-Z]{10}$/);
      const code = normalizePairingCode(secret);
      expect(code).toBe(secret);
      expect(code).toHaveLength(PAIR_CODE_LENGTH);
      for (const ch of code) expect(PAIRING_CODE_ALPHABET).toContain(ch);
      expect(view).toEqual({
        id: view.id,
        user: 'owner',
        deviceClass: 'mobile',
        issuedBy: `admin-${i}`,
        createdAt: T0,
        expiresAt: T0 + PAIR_CODE_TTL_MS,
        state: 'waiting',
      });
      // Neither the code nor its hash is in what administrators read.
      const listed = JSON.stringify(pc.list());
      expect(listed).not.toContain(code);
      expect(listed).not.toContain(createHash('sha256').update(code).digest('hex'));
    }
  });

  test('a new code of the same issuer replaces its unclaimed one; at most 4 are live', () => {
    const { pc } = codes();
    const first = pc.issue({ user: 'owner', deviceClass: 'mobile', issuer: 'ann' });
    const second = pc.issue({ user: 'owner', deviceClass: 'mobile', issuer: 'ann' });
    expect(pc.get(first.view.id)?.state).toBe('cancelled');
    expect(pc.get(second.view.id)?.state).toBe('waiting');
    expect(refusal(() => pc.claim(claimOf(first.secret, keyHex()))).code).toBe(PairingErrorCode.CodeExpired);

    for (let i = 1; i < MAX_LIVE_PAIR_CODES; i++) pc.issue({ user: 'owner', deviceClass: 'desktop', issuer: `other-${i}` });
    expect(pc.liveCount()).toBe(MAX_LIVE_PAIR_CODES);
    expect(() => pc.issue({ user: 'owner', deviceClass: 'desktop', issuer: 'one-more' })).toThrow(
      expect.objectContaining({ code: PairingErrorCode.CodesFull }),
    );
    // A replacement frees its own slot.
    expect(pc.issue({ user: 'owner', deviceClass: 'desktop', issuer: 'ann' }).view.state).toBe('waiting');
  });
});

describe('claiming pairing codes', () => {
  test('the first claim binds the code to the device key; the same key resumes, any other is refused', () => {
    const { pc, clock, emitted } = codes();
    const { view, secret } = pc.issue({ user: 'owner', deviceClass: 'mobile', issuer: 'ann' });
    const pubkey = keyHex();
    const before = emitted();
    clock.now += 1000;
    // Typed in lower case as people read it (`abcde-fghjk`): the same code.
    const claimed = pc.claim(claimOf(`${secret.slice(0, 5)}-${secret.slice(5)}`.toLowerCase(), pubkey));
    expect(emitted()).toBe(before + 1);
    expect(claimed.state).toBe('claimed');
    expect(claimed.claim).toEqual({
      pubkey,
      fingerprint: keyFingerprint(Buffer.from(pubkey, 'hex')),
      deviceName: 'Phone',
      transport: 'wss',
      remote: '192.0.2.7:50000',
      claimedAt: T0 + 1000,
      decideBy: T0 + 1000 + PAIR_CODE_APPROVAL_MS,
    });

    clock.now += 1000;
    expect(pc.claim(claimOf(secret, pubkey))).toEqual(claimed);
    expect(refusal(() => pc.claim(claimOf(secret, keyHex(), { limitKey: 'other' }))).code).toBe(PairingErrorCode.CodeInvalid);

    // Approved only as the key that claimed it.
    expect(() => pc.markApproved(view.id, 'dev-x', keyHex())).toThrow(expect.objectContaining({ code: 'conflict' }));
    expect(pc.get(view.id)?.state).toBe('claimed');
    // Used: approved, the code pairs nothing more.
    pc.markApproved(view.id, 'dev-1', pubkey);
    expect(pc.get(view.id)).toMatchObject({ state: 'approved', deviceId: 'dev-1' });
    expect(refusal(() => pc.claim(claimOf(secret, keyHex(), { limitKey: 'third' }))).code).toBe(PairingErrorCode.CodeInvalid);
  });

  test('a code of another device class is refused; a key has one claim at a time', () => {
    const { pc } = codes();
    const desktop = pc.issue({ user: 'owner', deviceClass: 'desktop', issuer: 'ann' });
    const pubkey = keyHex();
    expect(refusal(() => pc.claim(claimOf(desktop.secret, pubkey))).code).toBe(PairingErrorCode.DeviceClassMismatch);
    expect(pc.get(desktop.view.id)?.state).toBe('waiting');

    const a = pc.issue({ user: 'owner', deviceClass: 'mobile', issuer: 'bob' });
    const b = pc.issue({ user: 'owner', deviceClass: 'mobile', issuer: 'cid' });
    pc.claim(claimOf(a.secret, pubkey));
    pc.claim(claimOf(b.secret, pubkey));
    expect(pc.get(a.view.id)?.state).toBe('rejected');
    expect(pc.get(b.view.id)?.state).toBe('claimed');
  });

  test('an unclaimed code expires after its TTL, a claim after its decideBy; outcome says how a claim ended', async () => {
    const { pc, clock } = codes();
    const stale = pc.issue({ user: 'owner', deviceClass: 'mobile', issuer: 'ann' });
    clock.now += PAIR_CODE_TTL_MS;
    expect(refusal(() => pc.claim(claimOf(stale.secret, keyHex()))).code).toBe(PairingErrorCode.CodeExpired);
    expect(pc.get(stale.view.id)?.state).toBe('expired');

    const live = pc.issue({ user: 'owner', deviceClass: 'mobile', issuer: 'bob' });
    const pubkey = keyHex();
    pc.claim(claimOf(live.secret, pubkey));
    const outcome = pc.outcome(live.view.id);
    expect(pc.remainingMs(live.view.id)).toBe(PAIR_CODE_APPROVAL_MS);
    clock.now += PAIR_CODE_APPROVAL_MS;
    pc.prune();
    expect(await outcome).toBe('expired');
    expect(refusal(() => pc.claim(claimOf(live.secret, pubkey))).code).toBe(PairingErrorCode.CodeExpired);

    const declined = pc.issue({ user: 'owner', deviceClass: 'mobile', issuer: 'cid' });
    pc.claim(claimOf(declined.secret, pubkey));
    const rejected = pc.outcome(declined.view.id);
    expect(pc.cancel(declined.view.id).state).toBe('rejected');
    expect(await rejected).toBe('rejected');
    expect(refusal(() => pc.claim(claimOf(declined.secret, pubkey))).code).toBe(PairingErrorCode.Rejected);
    // An unclaimed code is cancelled; a decided one is not live.
    const unclaimed = pc.issue({ user: 'owner', deviceClass: 'mobile', issuer: 'dan' });
    expect(pc.cancel(unclaimed.view.id).state).toBe('cancelled');
    expect(() => pc.cancel(unclaimed.view.id)).toThrow(expect.objectContaining({ code: 'not_found' }));

    // Decided codes are forgotten after a while.
    clock.now += 60 * 60_000;
    expect(pc.list()).toEqual([]);
  });

  test('wrong codes: 5 per remote in a window, then that remote is refused while others go on', () => {
    const { pc, clock } = codes();
    const { secret } = pc.issue({ user: 'owner', deviceClass: 'mobile', issuer: 'ann' });
    const reports = [];
    for (let i = 0; i < MAX_PAIR_CODE_FAILURES_PER_REMOTE; i++) {
      reports.push(refusal(() => pc.claim(claimOf('00000-00000', keyHex(), { limitKey: 'evil' }))));
    }
    expect(reports.map((r) => r.code)).toEqual(Array(MAX_PAIR_CODE_FAILURES_PER_REMOTE).fill(PairingErrorCode.CodeInvalid));
    // Audited: the first, then the one reaching the limit with those left out.
    expect(reports.map((r) => r.audit)).toEqual([true, false, false, false, true]);
    expect(reports[4]!.suppressed).toBe(3);
    // Even the right code is refused to that remote now, not counted.
    expect(refusal(() => pc.claim(claimOf(secret, keyHex(), { limitKey: 'evil' }))).code).toBe(PairingErrorCode.CodeAttempts);
    expect(pc.claim(claimOf(secret, keyHex(), { limitKey: 'friend' })).state).toBe('claimed');

    clock.now += PAIR_CODE_FAILURE_WINDOW_MS;
    const next = pc.issue({ user: 'owner', deviceClass: 'mobile', issuer: 'bob' });
    expect(pc.claim(claimOf(next.secret, keyHex(), { limitKey: 'evil' })).state).toBe('claimed');
  });

  test('10 wrong codes on the hub burn every unclaimed code and lock code claims for the window', () => {
    const { pc, clock } = codes();
    const waiting = pc.issue({ user: 'owner', deviceClass: 'mobile', issuer: 'ann' });
    const claimed = pc.issue({ user: 'owner', deviceClass: 'mobile', issuer: 'bob' });
    const pubkey = keyHex();
    pc.claim(claimOf(claimed.secret, pubkey, { limitKey: 'phone' }));
    // Two wrong codes from each of five remotes: none reaches its own limit.
    const results = [];
    for (let i = 0; i < MAX_PAIR_CODE_FAILURES_PER_HUB; i++) {
      results.push(refusal(() => pc.claim(claimOf('11111-11111', keyHex(), { limitKey: `r${i % 5}` }))));
    }
    const last = results.at(-1)!;
    expect(last).toMatchObject({ code: PairingErrorCode.CodeInvalid, audit: true, burned: 1 });
    expect(pc.get(waiting.view.id)?.state).toBe('burned');
    // A claim already made stays for the administrator to decide.
    expect(pc.get(claimed.view.id)?.state).toBe('claimed');
    expect(pc.lockedUntil()).toBe(T0 + PAIR_CODE_FAILURE_WINDOW_MS);
    const fresh = pc.issue({ user: 'owner', deviceClass: 'mobile', issuer: 'cid' });
    expect(refusal(() => pc.claim(claimOf(fresh.secret, keyHex(), { limitKey: 'new' }))).code).toBe(PairingErrorCode.CodeAttempts);

    clock.now += PAIR_CODE_FAILURE_WINDOW_MS;
    expect(pc.lockedUntil()).toBeUndefined();
    expect(refusal(() => pc.claim(claimOf(waiting.secret, keyHex(), { limitKey: 'new' }))).code).toBe(PairingErrorCode.CodeAttempts);
    const after = pc.issue({ user: 'owner', deviceClass: 'mobile', issuer: 'dan' });
    expect(pc.claim(claimOf(after.secret, keyHex(), { limitKey: 'new' })).state).toBe('claimed');
  });
});

describe("Access's pairing codes", () => {
  test('approving a claim registers the device for the owner, created in a new database, and drops its pending request', async () => {
    let now = T0;
    const registered: ApprovedPairDevice[] = [];
    const access = new Access(DEFAULT_GRANTS, {
      now: () => now,
      onPairApproved: (d) => {
        registered.push(d);
        return { deviceId: 'dev-1' };
      },
    });
    expect(access.getUser('owner')).toBeUndefined();
    expect(() => access.issuePairCode({ user: 'nobody', deviceClass: 'mobile', issuer: 'x' })).toThrow(
      expect.objectContaining({ code: 'unknown_user' }),
    );
    const { view, secret } = access.issuePairCode({ user: 'owner', deviceClass: 'mobile', issuer: 'x' });
    await expect(access.approvePairCode(view.id)).rejects.toMatchObject({ code: PairingErrorCode.CodeNotClaimed });
    const pubkey = keyHex();
    access.submitPairRequest({ pubkey, deviceName: 'Phone', deviceClass: 'mobile' });
    now += 1000;
    access.claimPairCode(claimOf(secret, pubkey));

    const { approved, code } = await access.approvePairCode(view.id);
    expect(approved).toEqual({
      requestId: view.id,
      pubkey,
      deviceName: 'Phone',
      deviceClass: 'mobile',
      userId: 'owner',
      approvedAt: now,
      via: 'pair_code',
      deviceId: 'dev-1',
    });
    expect(registered).toHaveLength(1);
    expect(code).toMatchObject({ state: 'approved', deviceId: 'dev-1' });
    expect(access.getUser('owner')).toMatchObject({ id: 'owner', disabled: false });
    expect(access.listPendingPairRequests()).toEqual([]);
    await expect(access.approvePairCode(view.id)).rejects.toMatchObject({ code: 'conflict' });
  });

  test('a pending request is approved for the owner of a new database too', async () => {
    const access = new Access(DEFAULT_GRANTS);
    const req = access.submitPairRequest({ pubkey: keyHex(), deviceName: 'Desk', deviceClass: 'desktop' });
    expect((await access.approvePairRequest(req.id, 'owner')).userId).toBe('owner');
    expect(access.getUser('owner')).toBeDefined();
  });

  test('two approvals of one claim at once: one pairs the device, the other fails conflict', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const access = new Access(DEFAULT_GRANTS, {
      onPairApproved: async () => {
        calls++;
        await gate;
        return { deviceId: 'dev-1' };
      },
    });
    const { view, secret } = access.issuePairCode({ user: 'owner', deviceClass: 'desktop', issuer: 'x' });
    access.claimPairCode(claimOf(secret, keyHex(), { deviceClass: 'desktop' }));
    const both = Promise.allSettled([access.approvePairCode(view.id), access.approvePairCode(view.id)]);
    // Cancelling while it is being approved is refused too.
    expect(() => access.cancelPairCode(view.id)).toThrow(expect.objectContaining({ code: 'conflict' }));
    release();
    const [a, b] = await both;
    expect(a.status).toBe('fulfilled');
    expect(b).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ code: 'conflict' }) });
    expect(calls).toBe(1);
  });

  test('an approval refused when its code was withdrawn or its claim lapsed while the device was being registered', async () => {
    let now = T0;
    let release!: () => void;
    let registering!: () => void;
    const access = new Access(DEFAULT_GRANTS, {
      now: () => now,
      onPairApproved: async () => {
        registering();
        await new Promise<void>((r) => (release = r));
        return { deviceId: 'dev-1' };
      },
    });
    const approveWhile = async (meanwhile: () => void) => {
      const { view, secret } = access.issuePairCode({ user: 'owner', deviceClass: 'mobile', issuer: 'x' });
      access.claimPairCode(claimOf(secret, keyHex(), { limitKey: view.id }));
      const started = new Promise<void>((r) => (registering = r));
      const approval = access.approvePairCode(view.id);
      await started;
      meanwhile();
      release();
      return { view, approval };
    };

    // Pairing codes turned off meanwhile: the claim was rejected, and stays so.
    const off = await approveWhile(() => access.pairCodes.cancelLive());
    await expect(off.approval).rejects.toMatchObject({ code: 'conflict' });
    expect(access.pairCodes.get(off.view.id)).toMatchObject({ state: 'rejected' });
    expect(access.pairCodes.get(off.view.id)?.deviceId).toBeUndefined();

    // The claim's decideBy passed meanwhile.
    const late = await approveWhile(() => (now += PAIR_CODE_APPROVAL_MS + 1));
    await expect(late.approval).rejects.toMatchObject({ code: PairingErrorCode.CodeExpired });
    expect(access.pairCodes.get(late.view.id)).toMatchObject({ state: 'expired' });
  });

  test('every change of a code is an access event of kind pair_code; notify sends others', () => {
    const access = new Access(DEFAULT_GRANTS);
    const kinds: string[] = [];
    access.onChange((ev) => kinds.push(ev.kind));
    const { view } = access.issuePairCode({ user: 'owner', deviceClass: 'mobile', issuer: 'x' });
    access.cancelPairCode(view.id);
    access.notify('remote');
    expect(kinds).toEqual(['pair_code', 'pair_code', 'remote']);
  });
});
