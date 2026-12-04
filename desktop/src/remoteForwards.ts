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
import { openHublinkForwardStream, type RemoteSessionProvider } from './remoteRouter';

export { listenLocalLoopback, MAX_REMOTE_FORWARD_LABEL_LEN, sanitizeForwardLabel, type ListenLoopbackOptions, type LoopbackListening };

export const FORWARD_STREAM_CAPABILITY = 'forward.stream';
export const MAX_REMOTE_FORWARDS = 32;
export const MAX_REMOTE_FORWARD_CONNS = 128;
const DEFAULT_IDLE_MINUTES = 30;
const DEFAULT_USE_EVERY_MS = 1_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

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

  constructor(private readonly opts: RemoteForwardsOptions) {
    this.now = opts.now ?? Date.now;
    this.maxForwards = opts.maxForwards ?? MAX_REMOTE_FORWARDS;
    this.maxConns = opts.maxConns ?? MAX_REMOTE_FORWARD_CONNS;
    this.useEveryMs = opts.useEveryMs ?? DEFAULT_USE_EVERY_MS;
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
    this.opts.onChanged?.({
      hubId,
      rev,
      forwards,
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
    if (!check.ok && check.error === 'upgrade_required') {
      return { ok: true, available: false, rev, forwards, upgradeRequired: true, error: 'upgrade_required' };
    }
    return {
      ok: true,
      available: check.ok,
      rev,
      forwards,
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

  private async mutate(
    hubId: string,
    m: string,
    port: number,
    opts: { local?: number; label?: string | null; hasLabel?: boolean; mode?: RemoteForwardMode; defaultMode: RemoteForwardMode },
  ): Promise<RemoteForwardResult> {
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

  private async doMutate(
    keyObj: ForwardGrantKey,
    k: string,
    opts: { local?: number; label?: string | null; hasLabel?: boolean; mode?: RemoteForwardMode; defaultMode: RemoteForwardMode },
  ): Promise<RemoteForwardResult> {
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
        this.scheduleReap();
        this.emitChanged(keyObj.hubId);
        return { ok: true, forward: next.public() };
      }
      const changed = nextMode !== have.mode || nextLabel !== have.label;
      have.mode = nextMode;
      have.label = nextLabel;
      have.used = this.now();
      this.scheduleReap();
      if (changed) this.emitChanged(keyObj.hubId);
      return { ok: true, forward: have.public() };
    }

    if (this.entries.size >= this.maxForwards) {
      return { ok: false, error: 'too_many', message: `at most ${this.maxForwards} forwards allowed` };
    }
    const strict = opts.local !== undefined;
    let listening: LoopbackListening;
    try {
      listening = await this.bindLoopback(opts.local ?? keyObj.port, strict);
    } catch (err) {
      return this.classifyBindError(err);
    }
    if (this.closed) {
      for (const s of listening.servers) s.close();
      return { ok: false, error: 'unavailable', message: 'forwards manager closed' };
    }
    const entry = new RemoteForwardEntry(keyObj, listening, this.now(), {
      mode: opts.mode ?? opts.defaultMode,
      label: sanitizeForwardLabel(opts.label),
      suspended: false,
    });
    this.grants.add(k);
    this.entries.set(k, entry);
    this.attachServers(k, entry);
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
    if (!entry) return false;
    this.entries.delete(k);
    this.grants.delete(k);
    entry.end('stopped');
    this.scheduleReap();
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
    if (count > 0) this.emitChanged(hubId);
    return count;
  }

  /** Reconnect: resumes forwarding on kept local loopback listeners if the
   * backend still advertises `forward.stream` and device identity matches;
   * otherwise closes listeners immediately. */
  onHubReconnected(hubId: string, session: HublinkSession): number {
    const deviceId = this.opts.getDeviceId(hubId);
    if (!session.caps.includes(FORWARD_STREAM_CAPABILITY)) {
      return this.closeForHub(hubId, 'upgrade_required');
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
    return resumed;
  }

  /** Device revoked: immediately closes every loopback listener and revokes grants for `hubId`. */
  onHubRevoked(hubId: string): number {
    return this.closeForHub(hubId, 'device_revoked');
  }

  /** Hub deleted: immediately closes every loopback listener and revokes grants for `hubId`. */
  onHubRemoved(hubId: string): number {
    return this.closeForHub(hubId, 'hub_removed');
  }

  private closeForHub(hubId: string, reason: string): number {
    const stopped: Array<{ m: string; port: number }> = [];
    for (const [k, entry] of [...this.entries]) {
      if (entry.hubId !== hubId) continue;
      this.entries.delete(k);
      this.grants.delete(k);
      entry.end(reason);
      stopped.push({ m: entry.m, port: entry.port });
    }
    if (stopped.length > 0) {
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
