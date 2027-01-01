// @state desktop-forward-listeners | Paired hub, device, machine and remote port | reconnect, stop, disable or expiry | resume the reserved listener or restore the saved port | retire pending binds, retries and streams, keep manual records on exit | Desktop loopback listeners
// @state-input desktop-remote-forwards | Only a saved manual forward can be restored without a new request
// @state-input hub-partitions | Replacing the paired device retires its listeners
// A transient disconnect keeps loopback ports bound for the same device.
// Restoring a saved forward must reuse its original port. A replacement
// device or revoked pairing retires both the listener and its saved record.
// A disabled forward keeps its record and is made only when the user
// enables it (one try: a failure leaves it disabled).
import type { NativeSocketHandle } from '../../backend/shared/native/index';
import { inUse } from '../../backend/shared/host/loopback';
import { openHublinkForward } from '../../backend/shared/proto/hublink/bridge';
import { FORWARD_CAPABILITY, type HublinkSession, type MuxStream } from '../../backend/shared/proto/hublink/index';
import type {
  RemoteForward,
  RemoteForwardListResult,
  RemoteForwardMode,
  RemoteForwardOpenArgs,
  RemoteForwardResult,
  RemoteForwardSetArgs,
  RemoteForwardsChangedEvent,
  RemoteForwardError,
  RemoteUnrestoredForward,
  RemoteDisabledForward,
} from '@workspace/desktop-contract';
import {
  forwardKey,
  listenLocalLoopback,
  MAX_REMOTE_FORWARD_LABEL_LEN,
  RemoteForwardEntry,
  sanitizeForwardLabel,
  type ForwardKey,
  type ListenLoopbackOptions,
  type LoopbackListening,
} from './remoteForwards/loopback';
import { MAX_SAVED_REMOTE_FORWARDS, type RemoteForwardStore, type SavedRemoteForward } from './remoteForwards/saved';
import type { RemoteSessionProvider } from './remoteRouter';

export { listenLocalLoopback, MAX_REMOTE_FORWARD_LABEL_LEN, sanitizeForwardLabel, type ListenLoopbackOptions, type LoopbackListening };

export { FORWARD_CAPABILITY };
export const MAX_REMOTE_FORWARD_CONNS = 128;
const DEFAULT_IDLE_MINUTES = 30;
const MAX_TIMEOUT_MS = 2_147_483_647;
/** When a kept forward that could not be made is tried again, after each
 * failure in turn; then it waits for its Hub to connect again or the user. */
export const REMOTE_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000, 15_000, 30_000, 60_000, 120_000];

type ForwardSession = Pick<HublinkSession, 'caps' | 'openStream'>;
type Timer = ReturnType<typeof setTimeout>;
type Lifecycle = { phase: 'open' | 'monitoring' | 'closed' } | { phase: 'armed'; timer: Timer; dueAt: number };
type Waiting = { error: RemoteForwardError; attempts: number } & ({ phase: 'idle' | 'binding' } | { phase: 'scheduled'; timer: Timer });

// A stop removes this queue. Even if the same port is opened again, the
// retired queue can no longer install listeners or start another bind.
interface ForwardQueue extends ForwardKey {
  readonly session: ForwardSession;
  tail?: Promise<RemoteForwardResult>;
}

type MutateOpts = {
  local?: number;
  label?: string | null;
  mode?: RemoteForwardMode;
  defaultMode: RemoteForwardMode;
};

const byTarget = (a: Pick<ForwardKey, 'm' | 'port'>, b: Pick<ForwardKey, 'm' | 'port'>) =>
  a.m === b.m ? a.port - b.port : a.m < b.m ? -1 : 1;

export interface RemoteForwardsOptions {
  readonly sessions: RemoteSessionProvider<ForwardSession>;
  /** Returns the current device identity identifier (e.g. device pubkey hex) used to scope forwards. */
  readonly getDeviceId: (hubId: string) => string;
  readonly onChanged?: (ev: RemoteForwardsChangedEvent) => void;
  readonly listen?: (pref: number, opts?: ListenLoopbackOptions) => Promise<LoopbackListening>;
  readonly now?: () => number;
  readonly maxForwards?: number;
  readonly maxConns?: number;
  readonly idleMs?: () => number;
  /** Keeps the manual forwards; without it nothing is kept. */
  readonly store?: RemoteForwardStore;
  /** `REMOTE_RETRY_DELAYS_MS`. */
  readonly retryDelaysMs?: readonly number[];
  /** Optional activity lease hook acquired once per hub while it has active forward entries. */
  readonly acquireActivity?: (hubId: string) => () => void;
  readonly logger?: (line: string) => void;
}

/** Manages local loopback listeners for all remote Hub windows in the Desktop main process. */
export class RemoteForwardsManager {
  private readonly entries = new Map<string, RemoteForwardEntry>();
  private readonly inFlight = new Map<string, ForwardQueue>();
  private readonly retiring = new Map<string, Promise<void>>();
  private readonly revByHub = new Map<string, number>();
  private readonly now: () => number;
  private readonly maxForwards: number;
  private readonly maxConns: number;
  private lifecycle: Lifecycle = { phase: 'open' };
  /** The kept forwards, made or not, disabled or not, by forward key. */
  private readonly saved = new Map<string, SavedRemoteForward>();
  /** Those of them that are neither made nor disabled. */
  private readonly waiting = new Map<string, Waiting>();
  /** One session activity lease per hubId while active entries exist for that hub. */
  private readonly activityLeases = new Map<string, () => void>();

  constructor(private readonly opts: RemoteForwardsOptions) {
    this.now = opts.now ?? Date.now;
    this.maxForwards = Math.min(opts.maxForwards ?? MAX_SAVED_REMOTE_FORWARDS, MAX_SAVED_REMOTE_FORWARDS);
    this.maxConns = opts.maxConns ?? MAX_REMOTE_FORWARD_CONNS;
    // The kept forwards wait for their Hub's connection (onHubReconnected).
    let recs: SavedRemoteForward[] = [];
    try {
      recs = opts.store?.load(this.maxForwards) ?? [];
    } catch (err) {
      opts.logger?.(`forwards: reading the kept forwards: ${err instanceof Error ? err.message : String(err)}`);
    }
    for (const rec of recs.slice(0, this.maxForwards)) {
      const k = forwardKey(rec);
      this.saved.set(k, rec);
      if (!rec.disabled) this.waiting.set(k, { error: 'disconnected', attempts: 0, phase: 'idle' });
    }
  }

  // ---- Kept forwards ----

  private persist(): void {
    if (!this.opts.store) return;
    try {
      this.opts.store.save([...this.saved.values()]);
    } catch (err) {
      this.opts.logger?.(`forwards: keeping the forwards: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** What keeps forward e as it is now. */
  private record(e: RemoteForwardEntry): SavedRemoteForward {
    return {
      hubId: e.hubId,
      deviceId: e.deviceId,
      m: e.m,
      port: e.port,
      local: e.local,
      ...(e.label ? { label: e.label } : {}),
      created: e.created,
    };
  }

  /** Keeps a manual forward as it is now; an auto forward is not kept. */
  private keep(k: string, e: RemoteForwardEntry): void {
    // Without a store only a disabled forward is kept, until enabled.
    if (!this.opts.store) return void this.saved.delete(k);
    if (e.mode !== 'manual') {
      if (this.saved.delete(k)) this.persist();
      return;
    }
    const rec = this.record(e);
    const had = this.saved.get(k);
    if (had && !had.disabled && had.local === rec.local && had.label === rec.label && had.created === rec.created) return;
    this.saved.set(k, rec);
    this.persist();
  }

  private setWaiting(k: string, next?: Waiting): void {
    const previous = this.waiting.get(k);
    if (previous?.phase === 'scheduled') clearTimeout(previous.timer);
    if (next) this.waiting.set(k, next);
    else this.waiting.delete(k);
  }

  private retry(k: string, error: RemoteForwardError, attempts: number): void {
    const offline = error === 'disconnected' || error === 'revoked' || error === 'upgrade_required';
    const delay = offline ? undefined : (this.opts.retryDelaysMs ?? REMOTE_RETRY_DELAYS_MS)[attempts - 1];
    if (delay === undefined) return this.setWaiting(k, { phase: 'idle', error, attempts });
    const timer = setTimeout(() => {
      const pending = this.waiting.get(k);
      if (pending?.phase === 'scheduled' && pending.timer === timer) void this.attempt(k);
    }, delay);
    timer.unref?.();
    this.setWaiting(k, { phase: 'scheduled', error, attempts, timer });
  }

  /** Forgets the kept forwards `match` picks, made or not; those of them
   * that were not made (waiting or disabled), whose rows go with them. */
  private forgetWhere(match: (rec: SavedRemoteForward) => boolean): Array<{ m: string; port: number }> {
    const gone: Array<{ m: string; port: number }> = [];
    const before = this.saved.size;
    for (const [k, rec] of this.saved) {
      if (!match(rec)) continue;
      this.saved.delete(k);
      if (this.waiting.has(k) || rec.disabled) gone.push({ m: rec.m, port: rec.port });
      this.setWaiting(k);
    }
    if (before !== this.saved.size) this.persist();
    return gone;
  }

  private snapshot(hubId: string) {
    const deviceId = this.opts.getDeviceId(hubId);
    const forwards: RemoteForward[] = [];
    for (const entry of this.entries.values()) {
      if (entry.hubId === hubId && entry.deviceId === deviceId) forwards.push(entry.public());
    }
    const unrestored: RemoteUnrestoredForward[] = [];
    for (const [k, w] of this.waiting) {
      const rec = this.saved.get(k);
      if (!rec || rec.hubId !== hubId || rec.deviceId !== deviceId) continue;
      unrestored.push({
        hubId,
        m: rec.m,
        port: rec.port,
        local: rec.local,
        mode: 'manual',
        ...(rec.label ? { label: rec.label } : {}),
        created: rec.created,
        error: w.error,
        attempts: w.attempts,
        retrying: w.phase !== 'idle' || w.error === 'disconnected',
      });
    }
    const disabled: RemoteDisabledForward[] = [];
    for (const rec of this.saved.values()) {
      if (!rec.disabled || rec.hubId !== hubId || rec.deviceId !== deviceId) continue;
      disabled.push({
        hubId,
        m: rec.m,
        port: rec.port,
        local: rec.local,
        ...(rec.label ? { label: rec.label } : {}),
        created: rec.created,
      });
    }
    return {
      forwards: forwards.sort(byTarget),
      ...(unrestored.length ? { unrestored: unrestored.sort(byTarget) } : {}),
      ...(disabled.length ? { disabled: disabled.sort(byTarget) } : {}),
    };
  }

  private async attempt(k: string, reset = false): Promise<void> {
    const w = this.waiting.get(k);
    const rec = this.saved.get(k);
    if (!w || !rec || w.phase === 'binding' || this.lifecycle.phase === 'closed') return;
    const binding: Waiting = { phase: 'binding', error: w.error, attempts: reset ? 0 : w.attempts };
    this.setWaiting(k, binding);
    const res = await this.mutate(rec.hubId, rec.m, rec.port, { defaultMode: 'manual' }, rec.deviceId);
    if (res.ok || this.waiting.get(k) !== binding) return;
    this.retry(k, res.error, binding.attempts + 1);
    this.emitChanged(rec.hubId);
  }

  private pauseRetries(hubId: string, error: 'disconnected' | 'upgrade_required'): number {
    let count = 0;
    for (const [k, w] of this.waiting) {
      if (this.saved.get(k)?.hubId !== hubId) continue;
      this.setWaiting(k, { phase: 'idle', error, attempts: w.attempts });
      count++;
    }
    return count;
  }

  startReaper(): void {
    if (this.lifecycle.phase === 'open') this.transition({ phase: 'monitoring' });
    this.scheduleReap();
  }

  get hasReapTimer(): boolean {
    return this.lifecycle.phase === 'armed';
  }

  private transition(next: Lifecycle): void {
    if (this.lifecycle.phase === 'armed') clearTimeout(this.lifecycle.timer);
    this.lifecycle = next;
  }

  private idleMs(): number {
    return this.opts.idleMs?.() ?? DEFAULT_IDLE_MINUTES * 60_000;
  }

  private scheduleReap(): void {
    if (this.lifecycle.phase === 'open' || this.lifecycle.phase === 'closed') return;
    const idle = this.idleMs();
    let dueAt = Infinity;
    // Expiry is strictly after the idle interval, never at its boundary.
    if (idle > 0)
      for (const e of this.entries.values()) {
        if (e.mode === 'auto') dueAt = Math.min(dueAt, e.used + idle + 1);
      }
    if (this.lifecycle.phase === 'armed' && this.lifecycle.dueAt === dueAt) return;
    if (!Number.isFinite(dueAt)) return this.transition({ phase: 'monitoring' });
    const timer = setTimeout(
      () => {
        if (this.lifecycle.phase !== 'armed' || this.lifecycle.timer !== timer) return;
        this.transition({ phase: 'monitoring' });
        if (!this.reap(this.idleMs())) this.scheduleReap();
      },
      Math.min(MAX_TIMEOUT_MS, Math.max(1, dueAt - this.now())),
    );
    timer.unref?.();
    this.transition({ phase: 'armed', timer, dueAt });
  }

  private hasEntriesForHub(hubId: string): boolean {
    for (const entry of this.entries.values()) {
      if (entry.hubId === hubId) return true;
    }
    return false;
  }

  private syncActivity(hubId: string): void {
    if (this.lifecycle.phase === 'closed') return;
    const active = this.hasEntriesForHub(hubId);
    const held = this.activityLeases.get(hubId);
    if (active && !held) {
      const release = this.opts.acquireActivity?.(hubId);
      if (release) this.activityLeases.set(hubId, release);
    } else if (!active && held) {
      this.activityLeases.delete(hubId);
      held();
    }
  }

  private releaseAllActivities(): void {
    const releases = [...this.activityLeases.values()];
    this.activityLeases.clear();
    for (const release of releases) release();
  }

  private emitChanged(hubId: string, stopped?: Array<{ m: string; port: number }>): void {
    if (this.lifecycle.phase === 'closed') return;
    const rev = (this.revByHub.get(hubId) ?? 0) + 1;
    this.revByHub.set(hubId, rev);
    this.opts.onChanged?.({ hubId, rev, ...this.snapshot(hubId), ...(stopped?.length ? { stopped } : {}) });
  }

  private checkSessionForHub(
    hubId: string,
  ): { ok: true; session: ForwardSession } | { ok: false; error: 'upgrade_required' | 'revoked' | 'disconnected' } {
    const snap = this.opts.sessions.snapshot(hubId);
    if (snap.state === 'revoked') return { ok: false, error: 'revoked' };
    if (snap.state === 'upgrade_required') return { ok: false, error: 'upgrade_required' };
    if (snap.state !== 'connected') return { ok: false, error: 'disconnected' };
    if (!snap.session.caps.includes(FORWARD_CAPABILITY)) {
      return { ok: false, error: 'upgrade_required' };
    }
    return { ok: true, session: snap.session };
  }

  /** Lists active forwards strictly scoped to `(hubId, currentDeviceId)`. */
  list(hubId: string): RemoteForwardListResult {
    const rev = this.revByHub.get(hubId) ?? 0;
    if (this.lifecycle.phase === 'closed') return { ok: false, available: false, rev, forwards: [], error: 'unavailable' };
    const check = this.checkSessionForHub(hubId);
    return {
      ok: true,
      available: check.ok,
      rev,
      ...this.snapshot(hubId),
      ...(!check.ok ? { error: check.error } : {}),
      ...(!check.ok && check.error === 'upgrade_required' ? { upgradeRequired: true } : {}),
    };
  }

  open(hubId: string, args: RemoteForwardOpenArgs): Promise<RemoteForwardResult> {
    return this.mutate(hubId, args.m, args.port, { ...args, defaultMode: 'auto' });
  }

  set(hubId: string, args: RemoteForwardSetArgs): Promise<RemoteForwardResult> {
    return this.mutate(hubId, args.m, args.port, { ...args, defaultMode: 'manual' });
  }

  private retireQueue(k: string, queue: ForwardQueue | undefined): void {
    if (!queue?.tail) return;
    const prev = this.retiring.get(k);
    const settled = queue.tail.then(
      () => undefined,
      () => undefined,
    );
    const combined = prev ? prev.then(() => settled) : settled;
    this.retiring.set(k, combined);
    void combined.finally(() => {
      if (this.retiring.get(k) === combined) this.retiring.delete(k);
    });
  }

  private async mutate(hubId: string, m: string, port: number, opts: MutateOpts, deviceId?: string): Promise<RemoteForwardResult> {
    if (this.lifecycle.phase === 'closed') return { ok: false, error: 'unavailable', message: 'forwards manager closed' };
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, error: 'bad_request', message: 'port must be 1 to 65535' };
    }
    deviceId ??= this.opts.getDeviceId(hubId);
    if (!deviceId) return { ok: false, error: 'unavailable', message: 'missing device identity' };
    const target = { hubId, deviceId, m, port };
    const k = forwardKey(target);
    const check = this.checkSessionForHub(hubId);
    if (!check.ok) return check;
    const prior = this.inFlight.get(k);
    if (!prior && !this.entries.has(k) && !this.saved.has(k)) {
      // Reserve a slot before starting the asynchronous bind. Rebinding an
      // existing listener or restoring a saved port still uses just one slot;
      // a disabled forward keeps its own.
      const count = new Set([...this.entries.keys(), ...this.saved.keys(), ...this.inFlight.keys()]).size;
      if (count >= this.maxForwards) return { ok: false, error: 'too_many', message: `at most ${this.maxForwards} forwards allowed` };
    }
    if (prior && prior.session !== check.session) this.retireQueue(k, prior);
    const queue: ForwardQueue = prior?.session === check.session ? prior : { ...target, session: check.session };
    this.inFlight.set(k, queue);
    const execute = () => this.doMutate(k, queue, opts);
    const wait = queue.tail ?? this.retiring.get(k);
    const run = (wait ?? Promise.resolve()).then(execute, execute);
    queue.tail = run;
    try {
      const res = await run;
      const w = this.waiting.get(k);
      if (!res.ok && this.inFlight.get(k) === queue && w && w.phase !== 'binding' && w.error !== res.error) {
        w.error = res.error;
        this.emitChanged(hubId);
      }
      return res;
    } finally {
      if (this.inFlight.get(k) === queue && queue.tail === run) this.inFlight.delete(k);
    }
  }

  private blocked(k: string, queue: ForwardQueue): Extract<RemoteForwardResult, { ok: false }> | undefined {
    if (this.inFlight.get(k) !== queue || this.opts.getDeviceId(queue.hubId) !== queue.deviceId) {
      return { ok: false, error: 'unavailable', message: 'forward stopped or device changed' };
    }
    const check = this.checkSessionForHub(queue.hubId);
    if (!check.ok) return check;
    if (check.session !== queue.session) return { ok: false, error: 'disconnected' };
  }

  private async doMutate(k: string, queue: ForwardQueue, opts: MutateOpts): Promise<RemoteForwardResult> {
    const blocked = this.blocked(k, queue);
    if (blocked) return blocked;
    const have = this.entries.get(k);
    const kept = this.saved.get(k);
    const prior = have ?? kept;
    const mode = opts.mode ?? have?.mode ?? (kept ? 'manual' : opts.defaultMode);
    const label = opts.label === undefined ? prior?.label : sanitizeForwardLabel(opts.label);
    const local = opts.local ?? prior?.local;
    if (have && local === have.local) {
      const changed = mode !== have.mode || label !== have.label;
      have.mode = mode;
      have.label = label;
      have.used = this.now();
      this.scheduleReap();
      if (changed) {
        this.keep(k, have);
        this.emitChanged(queue.hubId);
      }
      return { ok: true, forward: have.public() };
    }

    // Both a rebind and a restore must use the exact local port requested.
    let listening: LoopbackListening;
    try {
      listening = await this.bindLoopback(local ?? queue.port, local !== undefined);
    } catch (err) {
      return this.classifyBindError(err);
    }
    const entry = new RemoteForwardEntry(queue, listening, this.now(), { mode, label, created: prior?.created });
    const stopped = this.blocked(k, queue);
    if (stopped || this.entries.get(k) !== have) {
      entry.end('cancelled');
      return stopped ?? { ok: false, error: 'unavailable', message: 'forward stopped while rebinding' };
    }
    this.entries.set(k, entry);
    this.setWaiting(k);
    this.attachServers(k, entry);
    have?.end('rebound');
    this.keep(k, entry);
    this.scheduleReap();
    this.syncActivity(entry.hubId);
    this.emitChanged(entry.hubId);
    return { ok: true, forward: entry.public() };
  }

  private async bindLoopback(pref: number, strict: boolean): Promise<LoopbackListening> {
    if (strict && (!Number.isInteger(pref) || pref < 1024 || pref > 65535)) {
      throw Object.assign(new Error('local port must be 1024 to 65535'), { code: 'bad_request' });
    }
    const listen = this.opts.listen ?? listenLocalLoopback;
    return await listen(pref, strict ? { strict: true } : undefined);
  }

  private classifyBindError(err: unknown): Extract<RemoteForwardResult, { ok: false }> {
    const code = (err as { code?: unknown } | null)?.code;
    const message = err instanceof Error ? err.message : String(err);
    if (code === 'port_in_use' || inUse(err)) return { ok: false, error: 'port_in_use', message };
    if (code === 'bad_request') return { ok: false, error: 'bad_request', message };
    return { ok: false, error: 'listen', message };
  }

  private attachServers(k: string, entry: RemoteForwardEntry): void {
    for (const srv of entry.servers) {
      const accept = async () => {
        for (;;) {
          const socket = await srv.accept();
          if (!socket) return;
          if (this.entries.get(k) !== entry) {
            socket.close();
            return;
          }
          this.accept(entry, socket);
        }
      };
      void accept().catch(() => {
        if (this.entries.get(k) !== entry) return;
        this.entries.delete(k);
        const prior = this.inFlight.get(k);
        this.inFlight.delete(k);
        this.retireQueue(k, prior);
        entry.end('listener_error');
        this.scheduleReap();
        if (this.saved.has(k)) this.retry(k, 'listen', 1);
        this.emitChanged(entry.hubId);
        this.syncActivity(entry.hubId);
      });
    }
  }

  private accept(entry: RemoteForwardEntry, sock: NativeSocketHandle): void {
    // Transient disconnect keeps loopback listener open, refusing new connections cleanly.
    if (!entry.active || entry.count >= this.maxConns || this.opts.getDeviceId(entry.hubId) !== entry.deviceId) {
      sock.close();
      return;
    }
    const check = this.checkSessionForHub(entry.hubId);
    if (!check.ok) {
      if (check.error === 'revoked') {
        this.onHubRevoked(entry.hubId);
      }
      sock.close();
      return;
    }
    const session = check.session;
    entry.used = this.now();
    if (entry.mode === 'auto') this.scheduleReap();
    let stream: MuxStream;
    try {
      stream = openHublinkForward(session, entry.m, entry.port);
    } catch {
      sock.close();
      return;
    }
    void entry.connect(sock, stream, this.now);
  }

  /** Explicitly stops one forward, closing its loopback listener. */
  stop(hubId: string, m: string, port: number): boolean {
    if (this.lifecycle.phase === 'closed') return false;
    const deviceId = this.opts.getDeviceId(hubId);
    const k = forwardKey({ hubId, deviceId, m, port });
    const entry = this.entries.get(k);
    const kept = this.saved.delete(k);
    const prior = this.inFlight.get(k);
    const pending = this.inFlight.delete(k);
    this.retireQueue(k, prior);
    this.setWaiting(k);
    if (kept) this.persist();
    if (!entry && !kept && !pending) return false;
    if (entry) {
      this.entries.delete(k);
      entry.end('stopped');
      this.scheduleReap();
    }
    this.emitChanged(hubId, [{ m, port }]);
    if (entry) this.syncActivity(hubId);
    return true;
  }

  /** Disables one forward, made or kept: closes its loopback listener and
   * keeps it, made again only when `set` or `open` enables it. */
  disable(hubId: string, m: string, port: number): boolean {
    if (this.lifecycle.phase === 'closed') return false;
    const deviceId = this.opts.getDeviceId(hubId);
    const k = forwardKey({ hubId, deviceId, m, port });
    const entry = this.entries.get(k);
    const rec = entry ? this.record(entry) : this.saved.get(k);
    if (!rec) return false;
    // Retires a pending bind (an enable too) and the tries.
    const prior = this.inFlight.get(k);
    this.inFlight.delete(k);
    this.retireQueue(k, prior);
    this.setWaiting(k);
    if (entry) {
      this.entries.delete(k);
      entry.end('disabled');
      this.scheduleReap();
    }
    this.saved.set(k, { ...rec, disabled: true });
    this.persist();
    this.emitChanged(hubId, [{ m, port }]);
    if (entry) this.syncActivity(hubId);
    return true;
  }

  private cancelPending(hubId: string, keep?: { deviceId: string; session: ForwardSession }): void {
    for (const [k, q] of this.inFlight) {
      if (q.hubId !== hubId || (keep && q.deviceId === keep.deviceId && q.session === keep.session)) continue;
      this.inFlight.delete(k);
      this.retireQueue(k, q);
      const pending = this.waiting.get(k);
      if (pending?.phase === 'binding') this.setWaiting(k, { phase: 'idle', error: 'disconnected', attempts: pending.attempts });
    }
  }

  /** Transient disconnect: keeps local loopback listeners open, drops active
   * piped sockets, and refuses new connections until `onHubReconnected`. */
  onHubDisconnected(hubId: string): number {
    this.cancelPending(hubId);
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.hubId !== hubId) continue;
      entry.suspend();
      count++;
    }
    const waits = this.pauseRetries(hubId, 'disconnected');
    if (count > 0 || waits > 0) this.emitChanged(hubId);
    return count;
  }

  /** Reconnect: resumes forwarding on kept local loopback listeners if the
   * backend still advertises `forward.stream` and device identity matches;
   * otherwise closes listeners immediately. */
  onHubReconnected(hubId: string, session: ForwardSession): number {
    if (this.lifecycle.phase === 'closed' || this.opts.sessions.snapshot(hubId).session !== session) return 0;
    const deviceId = this.opts.getDeviceId(hubId);
    this.cancelPending(hubId, { deviceId, session });
    const strangers = this.forgetWhere((rec) => rec.hubId === hubId && rec.deviceId !== deviceId);
    if (!session.caps.includes(FORWARD_CAPABILITY)) {
      return this.closeForHub(hubId, 'upgrade_required');
    }
    let resumed = 0;
    let closedWrongDevice = 0;
    for (const [k, entry] of [...this.entries]) {
      if (entry.hubId !== hubId) continue;
      if (entry.deviceId !== deviceId) {
        this.entries.delete(k);
        entry.end('device_changed');
        closedWrongDevice++;
        continue;
      }
      if (entry.resume(this.now())) resumed++;
    }
    if (resumed > 0 || closedWrongDevice > 0 || strangers.length) {
      this.scheduleReap();
      this.emitChanged(hubId);
    }
    if (closedWrongDevice > 0) this.syncActivity(hubId);
    for (const k of this.waiting.keys()) {
      if (this.saved.get(k)?.hubId === hubId) void this.attempt(k, true);
    }
    return resumed;
  }

  /** Device revoked: immediately closes every loopback listener for `hubId`. */
  onHubRevoked(hubId: string): number {
    return this.closeForHub(hubId, 'device_revoked');
  }

  /** Hub deleted: immediately closes every loopback listener for `hubId`. */
  onHubRemoved(hubId: string): number {
    return this.closeForHub(hubId, 'hub_removed');
  }

  private closeForHub(hubId: string, reason: 'device_revoked' | 'hub_removed' | 'upgrade_required'): number {
    const forget = reason !== 'upgrade_required';
    this.cancelPending(hubId);
    const stopped: Array<{ m: string; port: number }> = [];
    for (const [k, entry] of [...this.entries]) {
      if (entry.hubId !== hubId) continue;
      this.entries.delete(k);
      entry.end(reason);
      stopped.push({ m: entry.m, port: entry.port });
      if (!forget && this.saved.has(k)) this.setWaiting(k, { error: 'upgrade_required', attempts: 0, phase: 'idle' });
    }
    if (forget) stopped.push(...this.forgetWhere((rec) => rec.hubId === hubId));
    const waits = !forget && this.pauseRetries(hubId, 'upgrade_required');
    if (stopped.length > 0 || waits) {
      this.scheduleReap();
      this.emitChanged(hubId, stopped);
    }
    this.syncActivity(hubId);
    return stopped.length;
  }

  /** Expires `'auto'` forwards idle longer than `idleMs` (0 disables); never expires `'manual'` forwards. */
  reap(idleMs: number): number {
    if (idleMs <= 0) return 0;
    const t = this.now();
    const touchedHubs = new Set<string>();
    let reaped = 0;
    for (const [k, entry] of [...this.entries]) {
      if (entry.mode === 'manual') continue;
      entry.refresh(t);
      if (t - entry.used > idleMs) {
        this.entries.delete(k);
        const prior = this.inFlight.get(k);
        this.inFlight.delete(k);
        this.retireQueue(k, prior);
        entry.end('idle');
        touchedHubs.add(entry.hubId);
        reaped++;
      }
    }
    if (reaped > 0) this.scheduleReap();
    for (const hubId of touchedHubs) this.emitChanged(hubId);
    for (const hubId of touchedHubs) this.syncActivity(hubId);
    return reaped;
  }

  /** Closes all listeners and active connections on app exit. */
  closeAll(): void {
    if (this.lifecycle.phase === 'closed') return;
    this.transition({ phase: 'closed' });
    this.inFlight.clear();
    this.retiring.clear();
    this.revByHub.clear();
    for (const k of this.waiting.keys()) this.setWaiting(k);
    // App exit leaves the saved file alone, including during synchronous
    // close callbacks or later removal notifications.
    this.saved.clear();
    const listeners = [...this.entries.values()];
    this.entries.clear();
    for (const entry of listeners) entry.end('app_quit');
    this.releaseAllActivities();
  }
}
