// Only the hash of an issued code survives between requests. Compare all
// hashes on each attempt and burn unclaimed codes on repeated failures.
// One timer drives both expiry before a claim and the decision deadline.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  formatPairingCode,
  keyFingerprint,
  normalizePairingCode,
  pairingCodeFromBytes,
  PAIR_CODE_LENGTH,
  PairingErrorCode,
} from '#shared/proto/pairing/request.ts';
import { normalizeX25519Pubkey } from '../devices/identity.ts';
import { Fail } from '../fail.ts';
import { defaultRedactor } from '#shared/lib/redact.ts';
import { sanitizeDeviceName, sanitizeRemote } from './pairingInput.ts';
import {
  MAX_LIVE_PAIR_CODES,
  OWNER_USER,
  MAX_PAIR_CODE_FAILURES_PER_HUB,
  MAX_PAIR_CODE_FAILURES_PER_REMOTE,
  PAIR_CODE_APPROVAL_MS,
  PAIR_CODE_FAILURE_WINDOW_MS,
  PAIR_CODE_TTL_MS,
  type DeviceClass,
  type ApprovedPairDevice,
  type SubmitPairRequestInput,
  codeDeadline,
  type LiveCode,
  type WaitingCode,
  type ClaimedCode,
  type ApprovedCode,
  type ClosedCode,
  type PairCodeTransport,
  type PairCodeView,
} from './types.ts';

export const PAIR_CODE_KEEP_MS = 10 * 60_000;
export const MAX_KEPT_PAIR_CODES = 16;
/** Remote addresses whose wrong codes are counted at once; the oldest is
 * forgotten beyond. */
export const MAX_COUNTED_REMOTES = 256;

/** How a claim ended, for the session waiting on it. */
export type PairCodeOutcome = ApprovedCode | { state: 'rejected' | 'expired' };

export interface IssuePairCodeInput {
  deviceClass: DeviceClass;
  /** Who issued it: a new code of the same issuer replaces its unclaimed one. */
  issuer: string;
}

export interface ClaimPairCodeInput extends SubmitPairRequestInput {
  /** The code as typed or scanned (normalizePairingCode reads it). */
  code: string;
  transport: PairCodeTransport;
  /** Whose wrong codes are counted together: the WSS peer's IP, `ssh` for
   * connections relayed by dial. */
  limitKey: string;
}

/** What a refused claim tells the server about auditing it: wrong codes
 * are audited once per remote and window (and when a limit is reached),
 * with the number left out since. */
export interface ClaimFailureReport {
  readonly audit: boolean;
  readonly suppressed: number;
  /** Codes burned by this failure (the hub-wide limit reached). */
  readonly burned: number;
}

/** A refused claim (pairing errors of PairingErrorCode). */
export class PairCodeFail extends Fail {
  /** Set when the claim is refused (PairCodes.claim). */
  report: ClaimFailureReport = { audit: true, suppressed: 0, burned: 0 };
}

interface LiveEntry {
  view: LiveCode;
  readonly hash: Buffer;
  readonly waiters: Set<(o: PairCodeOutcome) => void>;
  readonly disposeSecret: () => void;
}

type Entry = LiveEntry | { readonly view: ClosedCode; readonly hash: Buffer; readonly decidedAt: number };

const sha256 = (text: string): Buffer => createHash('sha256').update(text, 'utf8').digest();

function outcomeOf(code: ClosedCode): PairCodeOutcome {
  if (code.state === 'approved') return structuredClone(code);
  return { state: code.state === 'expired' ? 'expired' : 'rejected' };
}

function withdraw(code: LiveCode): ClosedCode {
  return code.state === 'claimed' ? { ...code, state: 'rejected' } : { ...code, state: 'cancelled' };
}

/** Wrong codes per remote and for the whole hub within a sliding window,
 * and which refusals are audited: a remote's first in a window, the one
 * that reaches its limit, and the one that locks the hub. */
class AttemptLimiter {
  private readonly remotes = new Map<string, { failures: number[]; windowStart: number; suppressed: number }>();
  private hub: number[] = [];
  private lockedUntil = 0;

  /** Until when code claims are locked for the whole hub, if they are. */
  locked(now: number): number | undefined {
    return now < this.lockedUntil ? this.lockedUntil : undefined;
  }

  /** Whether claims from remote are refused now. */
  blocked(remote: string, now: number): boolean {
    this.prune(now);
    return now < this.lockedUntil || (this.remotes.get(remote)?.failures.length ?? 0) >= MAX_PAIR_CODE_FAILURES_PER_REMOTE;
  }

  /** Records a refusal of remote's claim (counted: a wrong code) and says
   * whether to audit it, with the refusals not audited since; lock:
   * whether it locked the hub. */
  record(remote: string, now: number, counted: boolean): { audit: boolean; suppressed: number; lock: boolean } {
    this.prune(now);
    let r = this.remotes.get(remote);
    const fresh = !r || now - r.windowStart >= PAIR_CODE_FAILURE_WINDOW_MS;
    if (!r) {
      if (this.remotes.size >= MAX_COUNTED_REMOTES) this.remotes.delete(this.remotes.keys().next().value!);
      r = { failures: [], windowStart: now, suppressed: 0 };
      this.remotes.set(remote, r);
    } else if (fresh) {
      r.windowStart = now;
    }
    let lock = false;
    if (counted) {
      r.failures.push(now);
      this.hub.push(now);
      if (this.hub.length >= MAX_PAIR_CODE_FAILURES_PER_HUB && now >= this.lockedUntil) {
        lock = true;
        this.lockedUntil = now + PAIR_CODE_FAILURE_WINDOW_MS;
      }
    }
    const audit = fresh || lock || (counted && r.failures.length === MAX_PAIR_CODE_FAILURES_PER_REMOTE);
    const suppressed = audit ? r.suppressed : 0;
    if (audit) r.suppressed = 0;
    else r.suppressed++;
    return { audit, suppressed, lock };
  }

  private prune(now: number): void {
    const since = now - PAIR_CODE_FAILURE_WINDOW_MS;
    this.hub = this.hub.filter((t) => t > since);
    for (const [k, r] of this.remotes) {
      r.failures = r.failures.filter((t) => t > since);
      if (r.failures.length === 0 && r.windowStart <= since) this.remotes.delete(k);
    }
  }
}

/** The hub's pairing codes (Access.pairCodes). */
export class PairCodes {
  private readonly entries = new Map<string, Entry>();
  private readonly limiter = new AttemptLimiter();
  private timer?: { at: number; handle: ReturnType<typeof setTimeout> };

  private readonly now: () => number;
  private readonly emit: () => void;
  private readonly random: (n: number) => Uint8Array;

  constructor(now: () => number, emit: () => void, random: (n: number) => Uint8Array = randomBytes) {
    this.now = now;
    this.emit = emit;
    this.random = random;
  }

  /** Reissuing replaces the same issuer's unclaimed code. */
  issue(i: IssuePairCodeInput): { view: WaitingCode; secret: string } {
    const now = this.now();
    this.prune();
    this.settleWhere(now, (v) => (v.state === 'waiting' && v.issuedBy === i.issuer ? withdraw(v) : undefined));
    if (this.liveCount() >= MAX_LIVE_PAIR_CODES) {
      throw new Fail(PairingErrorCode.CodesFull, 429, `at most ${MAX_LIVE_PAIR_CODES} pairing codes may be open`);
    }
    const code = pairingCodeFromBytes(this.random(PAIR_CODE_LENGTH));
    const id = Buffer.from(this.random(8)).toString('hex');
    const view: WaitingCode = {
      id,
      user: OWNER_USER,
      deviceClass: i.deviceClass,
      issuedBy: i.issuer,
      createdAt: now,
      expiresAt: now + PAIR_CODE_TTL_MS,
      state: 'waiting',
    };
    const d1 = defaultRedactor.register(code, 'paircode');
    const d2 = defaultRedactor.register(formatPairingCode(code), 'paircode');
    this.entries.set(id, {
      view,
      hash: sha256(code),
      waiters: new Set(),
      disposeSecret: () => {
        d1();
        d2();
      },
    });
    this.trim();
    this.changed();
    return { view: structuredClone(view), secret: code };
  }

  /** A device presents a code. The first claim binds it to the device's key
   * and starts the decision window (decideBy); the same key
   * presenting it again resumes its wait. Throws PairCodeFail. */
  claim(i: ClaimPairCodeInput): ClaimedCode {
    const now = this.now();
    this.prune();
    // counted: a wrong code, which the attempt limits count.
    const refuse = (f: PairCodeFail, counted: boolean): never => {
      const r = this.limiter.record(i.limitKey, now, counted);
      const burned = r.lock ? this.settleWhere(now, (v) => (v.state === 'waiting' ? { ...v, state: 'burned' } : undefined)) : 0;
      if (burned > 0) this.changed();
      f.report = { audit: r.audit, suppressed: r.suppressed, burned };
      throw f;
    };
    if (this.limiter.blocked(i.limitKey, now)) {
      refuse(new PairCodeFail(PairingErrorCode.CodeAttempts, 429, 'too many wrong pairing codes; try again later'), false);
    }
    const code = normalizePairingCode(i.code);
    // Every entry is compared, in constant time and without stopping at a match.
    const probe = sha256(code);
    let match: Entry | undefined;
    for (const e of this.entries.values()) {
      if (timingSafeEqual(e.hash, probe)) match = e;
    }
    const wrong = () => refuse(new PairCodeFail(PairingErrorCode.CodeInvalid, 403, 'the pairing code is not valid'), true);
    if (!code || !match) return wrong();
    const pubkey = normalizeX25519Pubkey(i.pubkey);
    if (!pubkey) throw new Fail('invalid', 400, 'invalid device public key');
    if ('decidedAt' in match) {
      const { view } = match;
      switch (view.state) {
        case 'burned':
          return refuse(
            new PairCodeFail(PairingErrorCode.CodeAttempts, 429, 'the pairing code was withdrawn after too many wrong codes'),
            false,
          );
        case 'expired':
        case 'cancelled':
          return refuse(new PairCodeFail(PairingErrorCode.CodeExpired, 410, 'the pairing code has expired'), false);
        case 'rejected':
          if (view.claim.pubkey === pubkey)
            return refuse(new PairCodeFail(PairingErrorCode.Rejected, 403, 'the pairing was declined'), false);
      }
      return wrong();
    }
    const { view } = match;
    if (view.state === 'claimed') return view.claim.pubkey === pubkey ? structuredClone(view) : wrong();
    if (view.deviceClass !== i.deviceClass) {
      return refuse(
        new PairCodeFail(PairingErrorCode.DeviceClassMismatch, 403, `the pairing code is for a ${view.deviceClass} device`),
        true,
      );
    }
    const deviceName = sanitizeDeviceName(i.deviceName);
    if (!deviceName) throw new Fail('invalid', 400, 'invalid device name');
    // A key may resume a claim or replace it with another one, never hold two.
    this.rejectClaims(pubkey, now);
    const remote = sanitizeRemote(i.remote);
    const claimed: ClaimedCode = {
      ...view,
      state: 'claimed',
      claim: {
        pubkey,
        fingerprint: keyFingerprint(Buffer.from(pubkey, 'hex')),
        deviceName,
        transport: i.transport,
        ...(remote ? { remote } : {}),
        claimedAt: now,
        decideBy: now + PAIR_CODE_APPROVAL_MS,
      },
    };
    match.view = claimed;
    this.changed();
    return structuredClone(claimed);
  }

  /** How the claim of code id ends: at once when it has, else when it is
   * approved, rejected or lapses. Aborting signal stops waiting (rejects). */
  outcome(id: string, signal?: AbortSignal): Promise<PairCodeOutcome> {
    const e = this.entries.get(id);
    if (!e) return Promise.resolve({ state: 'expired' });
    if ('decidedAt' in e) return Promise.resolve(outcomeOf(e.view));
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error('aborted'));
      const onAbort = () => {
        e.waiters.delete(waiter);
        reject(new Error('aborted'));
      };
      const waiter = (o: PairCodeOutcome) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(o);
      };
      e.waiters.add(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  remainingMs(id: string): number {
    const v = this.entries.get(id)?.view;
    return v?.state === 'claimed' ? Math.max(0, v.claim.decideBy - this.now()) : 0;
  }

  cancel(id: string): ClosedCode {
    this.prune();
    const e = this.entries.get(id);
    if (!e || 'decidedAt' in e) throw new Fail('not_found', 404, `pairing code ${id} is not open`);
    const next = withdraw(e.view);
    this.settle(e, next, this.now());
    this.changed();
    return structuredClone(next);
  }

  cancelLive(): number {
    const n = this.settleWhere(this.now(), withdraw);
    if (n) this.changed();
    return n;
  }

  /** No await between checking the live claim, registering its key and
   * settling its waiters. A failed registration leaves the claim open. */
  approve(id: string, register: (code: ClaimedCode) => ApprovedPairDevice): { approved: ApprovedPairDevice; code: ApprovedCode } {
    this.prune();
    const e = this.entries.get(id);
    if (!e) throw new Fail('not_found', 404, `pairing code ${id} not found`);
    if ('decidedAt' in e) {
      if (e.view.state === 'expired') throw new Fail(PairingErrorCode.CodeExpired, 410, `pairing code ${id} has expired`);
      throw new Fail('conflict', 409, `pairing code ${id} was already decided`);
    }
    if (e.view.state === 'waiting') throw new Fail(PairingErrorCode.CodeNotClaimed, 409, `no device has claimed pairing code ${id}`);
    const approved = register(e.view);
    const code: ApprovedCode = { ...e.view, state: 'approved', deviceId: approved.deviceId, user: approved.userId };
    this.settle(e, code, this.now());
    this.changed();
    return { approved, code: structuredClone(code) };
  }

  releaseClaimsOf(pubkey: string): void {
    if (this.rejectClaims(pubkey, this.now())) this.changed();
  }

  private rejectClaims(pubkey: string, now: number): number {
    return this.settleWhere(now, (v) => (v.state === 'claimed' && v.claim.pubkey === pubkey ? withdraw(v) : undefined));
  }

  prune(): void {
    const now = this.now();
    const expired = this.settleWhere(now, (v) => (codeDeadline(v) <= now ? { ...v, state: 'expired' } : undefined));
    for (const [id, e] of this.entries) {
      if ('decidedAt' in e && e.decidedAt + PAIR_CODE_KEEP_MS <= now) this.entries.delete(id);
    }
    this.trim();
    if (expired) this.changed();
  }

  /** The codes, live and recently decided, oldest first. */
  list(): PairCodeView[] {
    this.prune();
    return [...this.entries.values()]
      .map((e) => structuredClone(e.view))
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  }

  get(id: string): PairCodeView | undefined {
    this.prune();
    const e = this.entries.get(id);
    return e ? structuredClone(e.view) : undefined;
  }

  /** The codes waiting or claimed. */
  liveCount(): number {
    let n = 0;
    for (const e of this.entries.values()) if ('waiters' in e) n++;
    return n;
  }

  /** Until when code claims are locked for the whole hub, if they are. */
  lockedUntil(): number | undefined {
    return this.limiter.locked(this.now());
  }

  /** Tells the subscribers, and arms the timer for the next deadline. */
  private changed(): void {
    this.emit();
    this.arm();
  }

  private arm(): void {
    let next = Infinity;
    for (const e of this.entries.values()) {
      if ('waiters' in e) next = Math.min(next, codeDeadline(e.view));
    }
    if (next === this.timer?.at) return;
    if (this.timer) clearTimeout(this.timer.handle);
    this.timer = undefined;
    if (next === Infinity) return;
    const handle = setTimeout(
      () => {
        this.timer = undefined;
        this.prune();
        this.arm();
      },
      Math.max(0, next - this.now()) + 10,
    );
    handle.unref?.();
    this.timer = { at: next, handle };
  }

  private settle(e: LiveEntry, next: ClosedCode, now: number): void {
    this.entries.set(e.view.id, { hash: e.hash, view: next, decidedAt: now });
    e.disposeSecret();
    for (const w of e.waiters) w(outcomeOf(next));
  }

  private settleWhere(now: number, transition: (v: LiveCode) => ClosedCode | undefined): number {
    let count = 0;
    for (const e of this.entries.values()) {
      if ('decidedAt' in e) continue;
      const next = transition(e.view);
      if (!next) continue;
      this.settle(e, next, now);
      count++;
    }
    return count;
  }

  /** Keeps at most MAX_KEPT_PAIR_CODES decided codes. */
  private trim(): void {
    const decided = [...this.entries.values()].filter((e) => 'decidedAt' in e).sort((a, b) => a.decidedAt - b.decidedAt);
    for (const e of decided.slice(0, Math.max(0, decided.length - MAX_KEPT_PAIR_CODES))) this.entries.delete(e.view.id);
  }
}
