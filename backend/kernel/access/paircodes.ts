// One-time pairing codes (docs/features/46-remote-mode.md, SECURITY.md): an
// administrator issues a code for a user and a device class; a device the
// hub does not know presents it in the pairing-only mode, which binds the
// code to the device's Noise static key; the administrator compares the
// key's fingerprint on both screens and approves (or the claim lapses).
//
// Kept in memory only: a restart forgets every code. The hub keeps only the
// SHA-256 of each code, compares a presented one against every entry in
// constant time, and counts wrong codes per remote address and for the whole
// hub; too many burn every unclaimed code. One timer, armed for the next
// deadline of the live codes (at most MAX_LIVE_PAIR_CODES), expires them when
// they run out, so the administrators' pages hear of it at once; reading the
// codes expires them too (prune).
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  keyFingerprint,
  normalizePairingCode,
  pairingCodeFromBytes,
  PAIR_CODE_LENGTH,
  PairingErrorCode,
} from '#shared/proto/hublink/pairing.ts';
import { Fail } from '../fail.ts';
import { defaultRedactor } from '#shared/lib/redact.ts';
import { sanitizeDeviceName, sanitizeRemote } from './tags.ts';
import {
  MAX_LIVE_PAIR_CODES,
  MAX_PAIR_CODE_FAILURES_PER_HUB,
  MAX_PAIR_CODE_FAILURES_PER_REMOTE,
  PAIR_CODE_APPROVAL_MS,
  PAIR_CODE_FAILURE_WINDOW_MS,
  PAIR_CODE_TTL_MS,
  type DeviceClass,
  type PairCodeState,
  type PairCodeTransport,
  type PairCodeView,
} from './types.ts';

/** How long a decided code stays listed for the administrators, and how
 * many decided codes are kept at most. */
export const PAIR_CODE_KEEP_MS = 10 * 60_000;
export const MAX_KEPT_PAIR_CODES = 16;
/** Remote addresses whose wrong codes are counted at once; the oldest is
 * forgotten beyond. */
export const MAX_COUNTED_REMOTES = 256;

/** How a claim ended, for the session waiting on it. */
export type PairCodeOutcome = 'approved' | 'rejected' | 'expired';

const LIVE: ReadonlySet<PairCodeState> = new Set<PairCodeState>(['waiting', 'claimed']);

export const isLivePairCode = (v: Pick<PairCodeView, 'state'>): boolean => LIVE.has(v.state);

export interface IssuePairCodeInput {
  user: string;
  deviceClass: DeviceClass;
  /** Who issued it: a new code of the same issuer replaces its unclaimed one. */
  issuer: string;
}

export interface ClaimPairCodeInput {
  /** The code as typed or scanned (normalizePairingCode reads it). */
  code: string;
  /** The device's static X25519 public key (hex), from its Noise handshake. */
  pubkey: string;
  deviceName: string;
  deviceClass: DeviceClass;
  transport: PairCodeTransport;
  /** The remote address shown to the administrators, if any. */
  remote?: string;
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

interface Entry {
  view: PairCodeView;
  /** SHA-256 of the normalized code. */
  readonly hash: Buffer;
  /** When it left the live states. */
  decidedAt?: number;
  readonly waiters: Set<(o: PairCodeOutcome) => void>;
  disposeSecret?: () => void;
}

const sha256 = (text: string): Buffer => createHash('sha256').update(text, 'utf8').digest();

const copyView = (v: PairCodeView): PairCodeView => ({ ...v, ...(v.claim ? { claim: { ...v.claim } } : {}) });

function outcomeOf(state: PairCodeState): PairCodeOutcome | undefined {
  switch (state) {
    case 'approved':
      return 'approved';
    case 'expired':
      return 'expired';
    case 'rejected':
    case 'cancelled':
    case 'burned':
      return 'rejected';
    default:
      return undefined;
  }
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
  private readonly now: () => number;
  private readonly emit: () => void;
  private readonly random: (n: number) => Uint8Array;
  private timer?: ReturnType<typeof setTimeout>;
  private timerAt = Infinity;

  /** now: the hub's clock; emit: called after every change of a code's
   * state; random: the CSPRNG (tests give their own). */
  constructor(now: () => number, emit: () => void, random: (n: number) => Uint8Array = (n) => randomBytes(n)) {
    this.now = now;
    this.emit = emit;
    this.random = random;
  }

  /** Issues a code for user and deviceClass: its view and the code itself
   * (10 characters; people read it as `ABCDE-FGHJK`), which is never shown
   * again. The issuer's unclaimed code is cancelled; at most
   * MAX_LIVE_PAIR_CODES are live (pairing_codes_full). */
  issue(i: IssuePairCodeInput): { view: PairCodeView; secret: string } {
    const now = this.now();
    this.prune();
    let changed = false;
    for (const e of this.entries.values()) {
      if (e.view.state === 'waiting' && e.view.issuedBy === i.issuer) {
        this.settle(e, 'cancelled', now);
        changed = true;
      }
    }
    if (this.liveCount() >= MAX_LIVE_PAIR_CODES) {
      if (changed) this.changed();
      throw new Fail(PairingErrorCode.CodesFull, 429, `at most ${MAX_LIVE_PAIR_CODES} pairing codes may be open`);
    }
    const code = pairingCodeFromBytes(this.random(PAIR_CODE_LENGTH));
    const id = Buffer.from(this.random(8)).toString('hex');
    const view: PairCodeView = {
      id,
      user: i.user,
      deviceClass: i.deviceClass,
      issuedBy: i.issuer,
      createdAt: now,
      expiresAt: now + PAIR_CODE_TTL_MS,
      state: 'waiting',
    };
    const formatted = code.length === 10 ? `${code.slice(0, 5)}-${code.slice(5)}` : '';
    const d1 = defaultRedactor.register(code, 'paircode');
    const d2 = formatted ? defaultRedactor.register(formatted, 'paircode') : () => {};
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
    return { view: copyView(view), secret: code };
  }

  /** A device presents a code. The first claim binds it to the device's key
   * and starts the administrator's window (decideBy); the same key
   * presenting it again resumes its wait. Throws PairCodeFail. */
  claim(i: ClaimPairCodeInput): PairCodeView {
    const now = this.now();
    this.prune();
    // counted: a wrong code, which the attempt limits count.
    const refuse = (f: PairCodeFail, counted: boolean): never => {
      const r = this.limiter.record(i.limitKey, now, counted);
      let burned = 0;
      if (r.lock) burned = this.burnWaiting(now);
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
    const { view } = match;
    const mine = view.claim?.pubkey === i.pubkey;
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
        return mine ? refuse(new PairCodeFail(PairingErrorCode.Rejected, 403, 'the pairing was declined'), false) : wrong();
      case 'approved':
        return wrong();
      case 'claimed':
        // The device that claimed it resumes its wait; any other key is refused as a wrong code.
        return mine ? copyView(view) : wrong();
      case 'waiting':
        break;
    }
    if (view.deviceClass !== i.deviceClass) {
      return refuse(
        new PairCodeFail(PairingErrorCode.DeviceClassMismatch, 403, `the pairing code is for a ${view.deviceClass} device`),
        true,
      );
    }
    const deviceName = sanitizeDeviceName(i.deviceName);
    if (!deviceName) throw new Fail('invalid', 400, 'invalid device name');
    let pubkeyBytes: Buffer;
    try {
      pubkeyBytes = Buffer.from(i.pubkey, 'hex');
    } catch {
      pubkeyBytes = Buffer.alloc(0);
    }
    if (pubkeyBytes.byteLength !== 32) throw new Fail('invalid', 400, 'invalid device public key');
    // One claim per key: a key's earlier claim gives way to this one.
    for (const e of this.entries.values()) {
      if (e !== match && e.view.state === 'claimed' && e.view.claim?.pubkey === i.pubkey) this.settle(e, 'rejected', now);
    }
    const remote = sanitizeRemote(i.remote);
    view.state = 'claimed';
    view.claim = {
      pubkey: i.pubkey,
      fingerprint: keyFingerprint(pubkeyBytes),
      deviceName,
      transport: i.transport,
      ...(remote ? { remote } : {}),
      claimedAt: now,
      decideBy: now + PAIR_CODE_APPROVAL_MS,
    };
    this.changed();
    return copyView(view);
  }

  /** How the claim of code id ends: at once when it has, else when it is
   * approved, rejected or lapses. Aborting signal stops waiting (rejects). */
  outcome(id: string, signal?: AbortSignal): Promise<PairCodeOutcome> {
    const e = this.entries.get(id);
    if (!e) return Promise.resolve('expired');
    const done = outcomeOf(e.view.state);
    if (done) return Promise.resolve(done);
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

  /** Milliseconds left for the administrator to decide on code id's claim
   * (0 when it is not claimed). */
  remainingMs(id: string): number {
    const claim = this.entries.get(id)?.view.claim;
    return claim && this.entries.get(id)?.view.state === 'claimed' ? Math.max(0, claim.decideBy - this.now()) : 0;
  }

  /** Withdraws code id: an unclaimed one is cancelled, a claimed one
   * rejected. Throws not_found when it is not live. */
  cancel(id: string): PairCodeView {
    this.prune();
    const e = this.entries.get(id);
    if (!e || !isLivePairCode(e.view)) throw new Fail('not_found', 404, `pairing code ${id} is not open`);
    this.settle(e, e.view.state === 'claimed' ? 'rejected' : 'cancelled', this.now());
    this.changed();
    return copyView(e.view);
  }

  /** Withdraws every live code (pairing codes turned off); returns how many. */
  cancelLive(): number {
    const now = this.now();
    let n = 0;
    for (const e of this.entries.values()) {
      if (!isLivePairCode(e.view)) continue;
      this.settle(e, e.view.state === 'claimed' ? 'rejected' : 'cancelled', now);
      n++;
    }
    if (n > 0) this.changed();
    return n;
  }

  /** Records that code id's claim by pubkey was approved as device
   * deviceId. Refuses a code no longer claimed by pubkey (withdrawn, lapsed
   * or given way while the approval ran): pairing_code_expired for a lapsed
   * one, conflict otherwise; its decided state stays. */
  markApproved(id: string, deviceId: string, pubkey: string): PairCodeView {
    this.prune();
    const e = this.entries.get(id);
    if (!e?.view.claim) throw new Fail('not_found', 404, `pairing code ${id} was not claimed`);
    if (e.view.state !== 'claimed' || e.view.claim.pubkey !== pubkey) {
      if (e.view.state === 'expired') throw new Fail(PairingErrorCode.CodeExpired, 410, `pairing code ${id} has expired`);
      throw new Fail('conflict', 409, `pairing code ${id} is no longer claimed by that device`);
    }
    e.view.deviceId = deviceId;
    this.settle(e, 'approved', this.now());
    this.changed();
    return copyView(e.view);
  }

  /** Rejects the claims of pubkey other than code exceptId's; returns how many. */
  releaseClaimsOf(pubkey: string, exceptId?: string): number {
    const now = this.now();
    let n = 0;
    for (const e of this.entries.values()) {
      if (e.view.id === exceptId || e.view.state !== 'claimed' || e.view.claim?.pubkey !== pubkey) continue;
      this.settle(e, 'rejected', now);
      n++;
    }
    if (n > 0) this.changed();
    return n;
  }

  /** Expires what ran out of time (an unclaimed code past expiresAt, a claim
   * past decideBy) and forgets decided codes kept long enough. */
  prune(): void {
    const now = this.now();
    let changed = false;
    for (const e of this.entries.values()) {
      if ((e.view.state === 'waiting' && e.view.expiresAt <= now) || (e.view.state === 'claimed' && (e.view.claim?.decideBy ?? 0) <= now)) {
        this.settle(e, 'expired', now);
        changed = true;
      }
    }
    for (const [id, e] of this.entries) {
      if (e.decidedAt !== undefined && e.decidedAt + PAIR_CODE_KEEP_MS <= now) this.entries.delete(id);
    }
    this.trim();
    if (changed) this.changed();
  }

  /** The codes, live and recently decided, oldest first. */
  list(): PairCodeView[] {
    this.prune();
    return [...this.entries.values()].map((e) => copyView(e.view)).sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  }

  get(id: string): PairCodeView | undefined {
    this.prune();
    const e = this.entries.get(id);
    return e ? copyView(e.view) : undefined;
  }

  /** The codes waiting or claimed. */
  liveCount(): number {
    let n = 0;
    for (const e of this.entries.values()) if (isLivePairCode(e.view)) n++;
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

  /** Arms the one timer for the earliest deadline of a live code (an
   * unclaimed code's expiresAt, a claim's decideBy), or clears it. */
  private arm(): void {
    let next = Infinity;
    for (const e of this.entries.values()) {
      if (e.view.state === 'waiting') next = Math.min(next, e.view.expiresAt);
      else if (e.view.state === 'claimed' && e.view.claim) next = Math.min(next, e.view.claim.decideBy);
    }
    if (next === this.timerAt) return;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.timerAt = next;
    if (next === Infinity) return;
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        this.timerAt = Infinity;
        this.prune();
        this.arm();
      },
      Math.max(0, next - this.now()) + 10,
    );
    (this.timer as { unref?: () => void }).unref?.();
  }

  private settle(e: Entry, state: PairCodeState, now: number): void {
    e.view.state = state;
    const o = outcomeOf(state);
    if (!o) return;
    e.disposeSecret?.();
    e.disposeSecret = undefined;
    e.decidedAt = now;
    const waiters = [...e.waiters];
    e.waiters.clear();
    for (const w of waiters) w(o);
  }

  private burnWaiting(now: number): number {
    let n = 0;
    for (const e of this.entries.values()) {
      if (e.view.state !== 'waiting') continue;
      this.settle(e, 'burned', now);
      n++;
    }
    return n;
  }

  /** Keeps at most MAX_KEPT_PAIR_CODES decided codes. */
  private trim(): void {
    const decided = [...this.entries.values()].filter((e) => e.decidedAt !== undefined).sort((a, b) => a.decidedAt! - b.decidedAt!);
    for (const e of decided.slice(0, Math.max(0, decided.length - MAX_KEPT_PAIR_CODES))) this.entries.delete(e.view.id);
  }
}
