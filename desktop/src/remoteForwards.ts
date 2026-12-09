// Remote loopback port forwarding in the Desktop main process (PLAN.md §6.7):
//
//   - Listens strictly on loopback (`127.0.0.1` and `::1`, reusing
//     `backend/shared/host/loopback.ts`) inside the Desktop main process.
//   - Each accepted loopback TCP connection opens a hublink `forward` stream
//     on the `bulk` lane (`{ t: 'forward', m, port }`) and pipes raw bytes
//     bidirectionally with backpressure (via `./remoteForwards/loopback`).
//   - Requires backend capability `forward.stream`; returns `upgrade_required`
//     when a connected remote Hub lacks it.
//   - Grants & entries are strictly scoped to `(hubId, deviceId, machineId, port)`:
//     never shared across hubs even with identical machine IDs.
//   - Lifecycle: transient disconnect keeps local listeners open and resumes on
//     reconnect; revocation, removal, stop, or exit closes listeners immediately.
//   - Manual forwards are kept (`./remoteForwards/saved`, `remote-forwards.json`
//     in the app's data directory) and made again once their Hub is connected:
//     after the app starts and after a listener failed. One is made on the local
//     port it had and no other, for the same Hub and device identity; one that
//     cannot be made stays listed (`unrestored`) with why and is tried again
//     after `REMOTE_RETRY_DELAYS_MS`, a bounded number of times, then when the
//     Hub connects again or the user asks. Its record goes when it is stopped,
//     becomes an auto forward, the device is revoked or changed, or the Hub is
//     removed. Auto forwards are never kept: they end when unused.
import type { Socket } from 'node:net';
import { inUse } from '../../backend/shared/host/loopback';
import type { HublinkSession, MuxStream } from '../../backend/shared/proto/hublink/index';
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
} from '../../web/src/host/contract';
import {
  grantKey,
  listenLocalLoopback,
  MAX_REMOTE_FORWARD_LABEL_LEN,
  pipeSocketAndStream,
  RemoteForwardEntry,
  sanitizeForwardLabel,
  temporaryListenError,
  type ForwardGrantKey,
  type ListenLoopbackOptions,
  type LoopbackListening,
} from './remoteForwards/loopback';
import type { RemoteForwardStore, SavedRemoteForward } from './remoteForwards/saved';
import { openHublinkForwardStream, type RemoteSessionProvider } from './remoteRouter';

export { listenLocalLoopback, MAX_REMOTE_FORWARD_LABEL_LEN, sanitizeForwardLabel, type ListenLoopbackOptions, type LoopbackListening };

export const FORWARD_STREAM_CAPABILITY = 'forward.stream';
export const MAX_REMOTE_FORWARDS = 32;
export const MAX_REMOTE_FORWARD_CONNS = 128;
const DEFAULT_IDLE_MINUTES = 30;
const DEFAULT_USE_EVERY_MS = 1_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
/** When a kept forward that could not be made is tried again, after each
 * failure in turn; then it waits for its Hub to connect again or the user. */
export const REMOTE_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000, 15_000, 30_000, 60_000, 120_000];

/** A kept forward that is not made. */
interface Waiting {
  error: RemoteForwardError;
  attempts: number;
  busy: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

type MutateOpts = {
  local?: number;
  label?: string | null;
  hasLabel?: boolean;
  mode?: RemoteForwardMode;
  defaultMode: RemoteForwardMode;
};

export interface RemoteForwardsOptions {
  readonly sessions: RemoteSessionProvider;
  /** Returns the current device identity identifier (e.g. device pubkey hex) used to scope grants. */
  readonly getDeviceId: (hubId: string) => string;
  readonly onChanged?: (ev: RemoteForwardsChangedEvent) => void;
  readonly listen?: (pref: number, opts?: ListenLoopbackOptions) => Promise<LoopbackListening>;
  readonly openForwardStream?: (session: HublinkSession, m: string, port: number) => MuxStream;
  readonly now?: () => number;
  readonly maxForwards?: number;
  readonly maxConns?: number;
  readonly useEveryMs?: number;
  readonly idleMs?: () => number;
  readonly reapEveryMs?: number;
  /** Keeps the manual forwards; without it nothing is kept. */
  readonly store?: RemoteForwardStore;
  /** `REMOTE_RETRY_DELAYS_MS`. */
  readonly retryDelaysMs?: readonly number[];
  readonly logger?: (line: string) => void;
}

/** Manages local loopback listeners for all remote Hub windows in the Desktop main process. */
export class RemoteForwardsManager {
  private readonly entries = new Map<string, RemoteForwardEntry>();
  private readonly grants = new Set<string>();
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly revByHub = new Map<string, number>();
  private readonly now: () => number;
  private readonly maxForwards: number;
  private readonly maxConns: number;
  private readonly useEveryMs: number;
  private reaperEnabled = false;
  private reapTimer?: ReturnType<typeof setTimeout>;
  private reapDueAt?: number;
  private closed = false;
  /** The kept forwards, made or not, by grant key. */
  private readonly saved = new Map<string, SavedRemoteForward>();
  /** Those of them that are not made. */
  private readonly waiting = new Map<string, Waiting>();

  constructor(private readonly opts: RemoteForwardsOptions) {
    this.now = opts.now ?? Date.now;
    this.maxForwards = opts.maxForwards ?? MAX_REMOTE_FORWARDS;
    this.maxConns = opts.maxConns ?? MAX_REMOTE_FORWARD_CONNS;
    this.useEveryMs = opts.useEveryMs ?? DEFAULT_USE_EVERY_MS;
    // The kept forwards wait for their Hub's connection (onHubReconnected).
    let recs: SavedRemoteForward[] = [];
    try {
      recs = opts.store?.load() ?? [];
    } catch (err) {
      opts.logger?.(`forwards: reading the kept forwards: ${err instanceof Error ? err.message : String(err)}`);
    }
    for (const rec of recs.slice(0, this.maxForwards)) {
      const k = grantKey(rec);
      this.saved.set(k, rec);
      this.waiting.set(k, { error: 'disconnected', attempts: 0, busy: false });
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

  /** Keeps a manual forward as it is now; an auto forward is not kept. */
  private keep(k: string, e: RemoteForwardEntry): void {
    if (!this.opts.store) return;
    if (e.mode !== 'manual') {
      if (this.saved.delete(k)) this.persist();
      return;
    }
    const rec: SavedRemoteForward = {
      hubId: e.hubId,
      deviceId: e.deviceId,
      m: e.m,
      port: e.port,
      local: e.local,
      ...(e.label ? { label: e.label } : {}),
      created: e.created,
    };
    const had = this.saved.get(k);
    if (had && had.local === rec.local && had.label === rec.label && had.created === rec.created) return;
    this.saved.set(k, rec);
    this.persist();
  }

  private dropWaiting(k: string): boolean {
    const w = this.waiting.get(k);
    if (!w) return false;
    clearTimeout(w.timer);
    return this.waiting.delete(k);
  }

  /** Forgets the kept forwards `match` picks, made or not; those of them
   * that were not made. */
  private forgetWhere(match: (rec: SavedRemoteForward) => boolean): Array<{ m: string; port: number }> {
    const gone: Array<{ m: string; port: number }> = [];
    let any = false;
    for (const [k, rec] of [...this.saved]) {
      if (!match(rec)) continue;
      any = this.saved.delete(k) || any;
      if (this.dropWaiting(k)) gone.push({ m: rec.m, port: rec.port });
    }
    if (any) this.persist();
    return gone;
  }

  private unrestoredForHub(hubId: string): RemoteUnrestoredForward[] {
    const deviceId = this.opts.getDeviceId(hubId);
    const out: RemoteUnrestoredForward[] = [];
    for (const [k, w] of this.waiting) {
      const rec = this.saved.get(k);
      if (!rec || rec.hubId !== hubId || rec.deviceId !== deviceId) continue;
      out.push({
        hubId,
        m: rec.m,
        port: rec.port,
        local: rec.local,
        mode: 'manual',
        ...(rec.label ? { label: rec.label } : {}),
        created: rec.created,
        error: w.error,
        attempts: w.attempts,
        retrying: w.busy || w.timer !== undefined || w.error === 'disconnected',
      });
    }
    return out.sort((a, b) => (a.m !== b.m ? (a.m < b.m ? -1 : 1) : a.port - b.port));
  }

  /** One try of a kept forward that is not made, as it was kept. A failure
   * the Hub's connection explains waits for the connection; any other is
   * tried again after the next delay while there is one. */
  private async attempt(k: string): Promise<void> {
    const w = this.waiting.get(k);
    const rec = this.saved.get(k);
    if (!w || !rec || w.busy || this.closed) return;
    clearTimeout(w.timer);
    w.timer = undefined;
    w.busy = true;
    let res: RemoteForwardResult;
    try {
      res = await this.mutate(rec.hubId, rec.m, rec.port, { defaultMode: 'manual' });
    } finally {
      w.busy = false;
    }
    if (res.ok || this.waiting.get(k) !== w || this.closed) return;
    w.attempts++;
    const waits = res.error === 'disconnected' || res.error === 'revoked' || res.error === 'upgrade_required';
    const delay = waits ? undefined : (this.opts.retryDelaysMs ?? REMOTE_RETRY_DELAYS_MS)[w.attempts - 1];
    if (delay !== undefined) {
      w.timer = setTimeout(() => {
        w.timer = undefined;
        void this.attempt(k);
      }, delay);
      (w.timer as { unref?: () => void }).unref?.();
    }
    this.emitChanged(rec.hubId);
  }

  /** Makes again the kept forwards of `hubId` that are not made, with their
   * tries counted anew; those kept for another device identity are forgotten. */
  private restoreHub(hubId: string): void {
    const deviceId = this.opts.getDeviceId(hubId);
    const strangers = this.forgetWhere((rec) => rec.hubId === hubId && rec.deviceId !== deviceId);
    if (strangers.length > 0) this.emitChanged(hubId);
    for (const [k, w] of this.waiting) {
      if (this.saved.get(k)?.hubId !== hubId || w.busy) continue;
      w.attempts = 0;
      void this.attempt(k);
    }
  }

  /** Enables event-driven idle reaping of `'auto'` forwards (never reaps `'manual'`
   * forwards). Arms a single-shot expiry timer ONLY while at least one `'auto'`
   * forward exists, and disarms immediately when count reaches 0. */
  startReaper(): void {
    if (this.closed) return;
    this.reaperEnabled = true;
    this.scheduleReap();
  }

  /** Whether an idle-reap timer is currently armed (for unit tests). */
  get hasReapTimer(): boolean {
    return this.reapTimer !== undefined;
  }

  private clearReapTimer(): void {
    if (this.reapTimer !== undefined) {
      clearTimeout(this.reapTimer);
      this.reapTimer = undefined;
    }
    this.reapDueAt = undefined;
  }

  private scheduleReap(): void {
    if (!this.reaperEnabled || this.closed) {
      this.clearReapTimer();
      return;
    }
    const idleMs = this.opts.idleMs ? this.opts.idleMs() : DEFAULT_IDLE_MINUTES * 60_000;
    if (idleMs <= 0) {
      this.clearReapTimer();
      return;
    }
    let earliest = Infinity;
    for (const entry of this.entries.values()) {
      if (entry.closed || entry.mode === 'manual') continue;
      if (entry.used < earliest) earliest = entry.used;
    }
    if (!Number.isFinite(earliest)) {
      this.clearReapTimer();
      return;
    }
    // reap() expires when `now - used > idleMs` (strict >).
    const dueAt = earliest + idleMs + 1;
    if (this.reapTimer !== undefined && this.opts.reapEveryMs === undefined && this.reapDueAt === dueAt) {
      return;
    }
    this.clearReapTimer();
    let delay = Math.max(1, dueAt - this.now());
    if (this.opts.reapEveryMs !== undefined) delay = Math.min(delay, Math.max(1, this.opts.reapEveryMs));
    delay = Math.min(delay, MAX_TIMEOUT_MS);
    this.reapDueAt = dueAt;
    this.reapTimer = setTimeout(() => {
      this.reapTimer = undefined;
      this.reapDueAt = undefined;
      if (this.closed || !this.reaperEnabled) return;
      const currentIdleMs = this.opts.idleMs ? this.opts.idleMs() : DEFAULT_IDLE_MINUTES * 60_000;
      this.reap(currentIdleMs);
      this.scheduleReap();
    }, delay);
    (this.reapTimer as { unref?: () => void }).unref?.();
  }

  /** Whether `(hubId, deviceId, m, port)` has an active user-granted forward authorization. */
  hasGrant(hubId: string, deviceId: string, m: string, port: number): boolean {
    return this.grants.has(grantKey({ hubId, deviceId, m, port }));
  }

  private nextRev(hubId: string): number {
    const next = (this.revByHub.get(hubId) ?? 0) + 1;
    this.revByHub.set(hubId, next);
    return next;
  }

  private emitChanged(hubId: string, stopped?: Array<{ m: string; port: number }>): void {
    if (this.closed) return;
    const rev = this.nextRev(hubId);
    const forwards = this.listForHub(hubId);
    const unrestored = this.unrestoredForHub(hubId);
    this.opts.onChanged?.({
      hubId,
      rev,
      forwards,
      ...(unrestored.length ? { unrestored } : {}),
      ...(stopped?.length ? { stopped } : {}),
    });
  }

  private checkSessionForHub(
    hubId: string,
  ): { ok: true; session: HublinkSession } | { ok: false; error: 'upgrade_required' | 'revoked' | 'disconnected' } {
    const snap = this.opts.sessions.snapshot(hubId);
    if (snap.state === 'revoked') return { ok: false, error: 'revoked' };
    if (snap.state === 'upgrade_required') return { ok: false, error: 'upgrade_required' };
    if (snap.state !== 'connected' || !snap.session) return { ok: false, error: 'disconnected' };
    if (!snap.session.caps.includes(FORWARD_STREAM_CAPABILITY)) {
      return { ok: false, error: 'upgrade_required' };
    }
    return { ok: true, session: snap.session };
  }

  /** Lists active forwards strictly scoped to `(hubId, currentDeviceId)`. */
  list(hubId: string): RemoteForwardListResult {
    const check = this.checkSessionForHub(hubId);
    const rev = this.revByHub.get(hubId) ?? 0;
    const forwards = this.listForHub(hubId);
    const kept = this.unrestoredForHub(hubId);
    const unrestored = kept.length ? { unrestored: kept } : {};
    if (!check.ok && check.error === 'upgrade_required') {
      return { ok: true, available: false, rev, forwards, ...unrestored, upgradeRequired: true, error: 'upgrade_required' };
    }
    return {
      ok: true,
      available: check.ok,
      rev,
      forwards,
      ...unrestored,
      ...(!check.ok ? { error: check.error } : {}),
    };
  }

  private listForHub(hubId: string): RemoteForward[] {
    const deviceId = this.opts.getDeviceId(hubId);
    const out: RemoteForward[] = [];
    for (const e of this.entries.values()) {
      if (e.hubId === hubId && e.deviceId === deviceId && !e.closed) {
        out.push(e.public());
      }
    }
    return out.sort((a, b) => (a.m !== b.m ? (a.m < b.m ? -1 : 1) : a.port - b.port));
  }

  /** Opens (or ensures) a local loopback forward on `hubId` for `(m, port)` (defaults to `'auto'`). */
  async open(hubId: string, args: RemoteForwardOpenArgs): Promise<RemoteForwardResult> {
    return await this.mutate(hubId, args.m, args.port, {
      local: args.local,
      label: args.label,
      mode: args.mode,
      defaultMode: 'auto',
    });
  }

  /** Creates or updates a local loopback forward (defaults to `'manual'` when creating). */
  async set(hubId: string, args: RemoteForwardSetArgs): Promise<RemoteForwardResult> {
    return await this.mutate(hubId, args.m, args.port, {
      local: args.local,
      label: args.label,
      hasLabel: 'label' in args,
      mode: args.mode,
      defaultMode: 'manual',
    });
  }

  private async mutate(hubId: string, m: string, port: number, opts: MutateOpts): Promise<RemoteForwardResult> {
    const res = await this.mutateOnce(hubId, m, port, opts);
    // Why a kept forward is not made is said in its row.
    if (!res.ok && !this.closed) {
      const deviceId = this.opts.getDeviceId(hubId);
      const w = deviceId ? this.waiting.get(grantKey({ hubId, deviceId, m, port })) : undefined;
      if (w && w.error !== res.error) {
        w.error = res.error;
        if (!w.busy) this.emitChanged(hubId);
      } else if (w) w.error = res.error;
    }
    return res;
  }

  private async mutateOnce(hubId: string, m: string, port: number, opts: MutateOpts): Promise<RemoteForwardResult> {
    if (this.closed) return { ok: false, error: 'unavailable', message: 'forwards manager closed' };
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, error: 'bad_request', message: 'port must be 1 to 65535' };
    }
    const check = this.checkSessionForHub(hubId);
    if (!check.ok) {
      return {
        ok: false,
        error: check.error,
        message:
          check.error === 'upgrade_required'
            ? 'Remote Hub does not support forward.stream; upgrade the remote Hub.'
            : check.error === 'revoked'
              ? 'Device has been revoked by the remote Hub.'
              : 'Remote Hub is disconnected.',
      };
    }
    const deviceId = this.opts.getDeviceId(hubId);
    if (!deviceId) return { ok: false, error: 'unavailable', message: 'missing device identity' };

    const keyObj: ForwardGrantKey = { hubId, deviceId, m, port };
    const k = grantKey(keyObj);

    while (this.inFlight.has(k)) {
      await this.inFlight.get(k)?.catch(() => {});
    }

    const run = this.doMutate(keyObj, k, opts);
    this.inFlight.set(k, run);
    try {
      return await run;
    } finally {
      if (this.inFlight.get(k) === run) this.inFlight.delete(k);
    }
  }

  private async doMutate(keyObj: ForwardGrantKey, k: string, opts: MutateOpts): Promise<RemoteForwardResult> {
    const have = this.entries.get(k);
    if (have && !have.closed) {
      const nextMode = opts.mode ?? have.mode;
      const nextLabel = opts.hasLabel || opts.label !== undefined ? sanitizeForwardLabel(opts.label) : have.label;
      if (opts.local !== undefined && opts.local !== have.local) {
        let listening: LoopbackListening;
        try {
          listening = await this.bindLoopback(opts.local, true);
        } catch (err) {
          return this.classifyBindError(err);
        }
        if (this.closed || have.closed || this.entries.get(k) !== have) {
          for (const s of listening.servers) s.close();
          return { ok: false, error: 'unavailable', message: 'forward stopped while rebinding' };
        }
        const next = new RemoteForwardEntry(keyObj, listening, this.now(), {
          mode: nextMode,
          label: nextLabel,
          created: have.created,
          suspended: have.suspended,
        });
        this.entries.set(k, next);
        this.attachServers(k, next);
        have.end('rebound');
        this.keep(k, next);
        this.scheduleReap();
        this.emitChanged(keyObj.hubId);
        return { ok: true, forward: next.public() };
      }
      const changed = nextMode !== have.mode || nextLabel !== have.label;
      have.mode = nextMode;
      have.label = nextLabel;
      have.used = this.now();
      this.scheduleReap();
      if (changed) {
        this.keep(k, have);
        this.emitChanged(keyObj.hubId);
      }
      return { ok: true, forward: have.public() };
    }

    // A kept forward that is not made is made as it was kept unless the
    // user says otherwise: on the local port it had, and no other.
    const kept = this.waiting.has(k) ? this.saved.get(k) : undefined;
    // The kept forwards that are not made count: each has its place.
    const others = this.waiting.size - (this.waiting.has(k) ? 1 : 0);
    if (this.entries.size + others >= this.maxForwards) {
      return { ok: false, error: 'too_many', message: `at most ${this.maxForwards} forwards allowed` };
    }
    const local = opts.local ?? kept?.local;
    const strict = local !== undefined;
    let listening: LoopbackListening;
    try {
      listening = await this.bindLoopback(local ?? keyObj.port, strict);
    } catch (err) {
      return this.classifyBindError(err);
    }
    if (this.closed) {
      for (const s of listening.servers) s.close();
      return { ok: false, error: 'unavailable', message: 'forwards manager closed' };
    }
    const entry = new RemoteForwardEntry(keyObj, listening, this.now(), {
      mode: opts.mode ?? (kept ? 'manual' : opts.defaultMode),
      label: kept && !opts.hasLabel && opts.label === undefined ? kept.label : sanitizeForwardLabel(opts.label),
      ...(kept ? { created: kept.created } : {}),
      suspended: false,
    });
    this.grants.add(k);
    this.entries.set(k, entry);
    this.dropWaiting(k);
    this.attachServers(k, entry);
    this.keep(k, entry);
    this.scheduleReap();
    this.emitChanged(keyObj.hubId);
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
      srv.on('connection', (sock) => this.accept(entry, sock));
      srv.on('error', (err) => {
        if (temporaryListenError(err)) return;
        if (this.entries.get(k) === entry) {
          this.entries.delete(k);
          this.grants.delete(k);
          entry.end('listener_error');
          this.scheduleReap();
          // A kept forward stays listed, not made, and is tried again.
          if (this.saved.has(k) && !this.closed) {
            const w: Waiting = { error: 'listen', attempts: 1, busy: false };
            this.waiting.set(k, w);
            const delay = (this.opts.retryDelaysMs ?? REMOTE_RETRY_DELAYS_MS)[0];
            if (delay !== undefined) {
              w.timer = setTimeout(() => {
                w.timer = undefined;
                void this.attempt(k);
              }, delay);
              (w.timer as { unref?: () => void }).unref?.();
            }
          }
          this.emitChanged(entry.hubId);
        }
      });
    }
  }

  private accept(entry: RemoteForwardEntry, sock: Socket): void {
    sock.on('error', () => {});
    // Transient disconnect keeps loopback listener open, refusing new connections cleanly.
    if (entry.closed || entry.suspended || entry.conns >= this.maxConns) {
      sock.destroy();
      return;
    }
    const check = this.checkSessionForHub(entry.hubId);
    if (!check.ok) {
      if (check.error === 'revoked') {
        this.onHubRevoked(entry.hubId);
      }
      sock.destroy();
      return;
    }
    const session = check.session;
    entry.conns++;
    entry.used = this.now();
    if (entry.mode === 'auto') this.scheduleReap();
    entry.sockets.add(sock);
    sock.once('close', () => {
      entry.conns = Math.max(0, entry.conns - 1);
      entry.sockets.delete(sock);
    });

    let stream: MuxStream;
    try {
      const opener = this.opts.openForwardStream ?? openHublinkForwardStream;
      stream = opener(session, entry.m, entry.port);
    } catch {
      sock.destroy();
      return;
    }
    entry.streams.add(stream);
    pipeSocketAndStream(entry, sock, stream, {
      now: this.now,
      useEveryMs: this.useEveryMs,
      onAutoUsed: () => this.scheduleReap(),
    });
  }

  /** Explicitly stops one forward, closing its loopback listener and revoking its grant. */
  stop(hubId: string, m: string, port: number): boolean {
    const deviceId = this.opts.getDeviceId(hubId);
    const k = grantKey({ hubId, deviceId, m, port });
    const entry = this.entries.get(k);
    const kept = this.saved.delete(k);
    this.dropWaiting(k);
    if (kept) this.persist();
    if (!entry && !kept) return false;
    if (entry) {
      this.entries.delete(k);
      this.grants.delete(k);
      entry.end('stopped');
      this.scheduleReap();
    }
    this.emitChanged(hubId, [{ m, port }]);
    return true;
  }

  /** Transient disconnect: keeps local loopback listeners open, drops active
   * piped sockets, and refuses new connections until `onHubReconnected`. */
  onHubDisconnected(hubId: string): number {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.hubId !== hubId || entry.closed) continue;
      entry.suspended = true;
      entry.dropActiveConnections('hub_disconnected');
      count++;
    }
    // The kept forwards that are not made wait for the connection.
    let waits = 0;
    for (const [k, w] of this.waiting) {
      if (this.saved.get(k)?.hubId !== hubId) continue;
      clearTimeout(w.timer);
      w.timer = undefined;
      w.error = 'disconnected';
      waits++;
    }
    if (count > 0 || waits > 0) this.emitChanged(hubId);
    return count;
  }

  /** Reconnect: resumes forwarding on kept local loopback listeners if the
   * backend still advertises `forward.stream` and device identity matches;
   * otherwise closes listeners immediately. */
  onHubReconnected(hubId: string, session: HublinkSession): number {
    const deviceId = this.opts.getDeviceId(hubId);
    if (!session.caps.includes(FORWARD_STREAM_CAPABILITY)) {
      return this.closeForHub(hubId, 'upgrade_required', false);
    }
    let resumed = 0;
    let closedWrongDevice = 0;
    for (const [k, entry] of [...this.entries]) {
      if (entry.hubId !== hubId || entry.closed) continue;
      if (entry.deviceId !== deviceId) {
        this.entries.delete(k);
        this.grants.delete(k);
        entry.end('device_changed');
        closedWrongDevice++;
        continue;
      }
      if (entry.suspended) {
        entry.suspended = false;
        entry.used = this.now();
        resumed++;
      }
    }
    if (resumed > 0 || closedWrongDevice > 0) {
      this.scheduleReap();
      this.emitChanged(hubId);
    }
    this.restoreHub(hubId);
    return resumed;
  }

  /** Device revoked: immediately closes every loopback listener and revokes grants for `hubId`. */
  onHubRevoked(hubId: string): number {
    return this.closeForHub(hubId, 'device_revoked', true);
  }

  /** Hub deleted: immediately closes every loopback listener and revokes grants for `hubId`. */
  onHubRemoved(hubId: string): number {
    return this.closeForHub(hubId, 'hub_removed', true);
  }

  /** Closes the forwards of `hubId`. With `forget` the kept ones are
   * forgotten (the device was revoked, the Hub removed); else they stay
   * listed, not made, until the Hub serves them again. */
  private closeForHub(hubId: string, reason: string, forget: boolean): number {
    const stopped: Array<{ m: string; port: number }> = [];
    for (const [k, entry] of [...this.entries]) {
      if (entry.hubId !== hubId) continue;
      this.entries.delete(k);
      this.grants.delete(k);
      entry.end(reason);
      stopped.push({ m: entry.m, port: entry.port });
      if (!forget && this.saved.has(k)) this.waiting.set(k, { error: 'upgrade_required', attempts: 0, busy: false });
    }
    let waits = 0;
    if (forget) stopped.push(...this.forgetWhere((rec) => rec.hubId === hubId));
    else {
      for (const [k, w] of this.waiting) {
        if (this.saved.get(k)?.hubId !== hubId) continue;
        clearTimeout(w.timer);
        w.timer = undefined;
        w.error = 'upgrade_required';
        waits++;
      }
    }
    if (stopped.length > 0 || waits > 0) {
      this.scheduleReap();
      this.emitChanged(hubId, stopped);
    }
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
      if (t - entry.used > idleMs) {
        this.entries.delete(k);
        this.grants.delete(k);
        entry.end('idle');
        touchedHubs.add(entry.hubId);
        reaped++;
      }
    }
    if (reaped > 0) this.scheduleReap();
    for (const hubId of touchedHubs) this.emitChanged(hubId);
    return reaped;
  }

  /** Closes all listeners and active connections on app exit. */
  closeAll(): void {
    this.closed = true;
    this.reaperEnabled = false;
    this.clearReapTimer();
    for (const entry of this.entries.values()) entry.end('app_quit');
    this.entries.clear();
    this.grants.clear();
    for (const w of this.waiting.values()) clearTimeout(w.timer);
    this.waiting.clear();
  }

  /** Inspection helper for unit tests. */
  inspectEntry(
    hubId: string,
    deviceId: string,
    m: string,
    port: number,
  ): { local: number; suspended: boolean; mode: RemoteForwardMode; label?: string; conns: number; listening: boolean } | undefined {
    const e = this.entries.get(grantKey({ hubId, deviceId, m, port }));
    if (!e) return undefined;
    return {
      local: e.local,
      suspended: e.suspended,
      mode: e.mode,
      label: e.label,
      conns: e.conns,
      listening: !e.closed && e.servers.some((s) => s.listening),
    };
  }
}
