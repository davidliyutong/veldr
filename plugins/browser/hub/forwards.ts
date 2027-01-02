// @state port-forwards | Machine target and listening port | idle, stop, disable, failure or target removal | restore matching manual registrations | close owned connections and retain manual intent until removed | Hub forward registrations and live listeners
// @state-input saved-forwards | Rebind only matching manual registrations and keep failed attempts available for retry
// Port forwards: a service that listens on a machine's loopback, reachable
// on the hub host's loopback as ssh -L makes it. A forward listens on a
// loopback port of the hub's host, on both loopback addresses, and
// carries each connection to the machine's port through its agent (the
// dial action), so a page of the UI on the hub's host can show the
// service in a browser pane under http://localhost:<port>.
//
// The listeners are on loopback only and exist only while their forward
// does: the Forwards own them, and a forward ends when it is stopped,
// unused for the idle time (auto forwards only: manual forwards are exempt
// from browser.forwardIdle), its machine removed, the feature turned off,
// its listener failed for good, or the Forwards closed (the hub stopped);
// its connections end with it. At most maxForwards forwards, maxConns
// connections each.
//
// A manual forward is kept (ForwardStore: the machine, its port, the local
// port it has, its label, when it was made and the machine's target then)
// and made again by restore: when the hub starts, when the feature is
// turned on again, and after its listener failed. It is made on the local
// port it had and no other, for the machine of that id only while its
// target is the one kept. One that cannot be made stays listed
// (unrestored) with why, is tried again after retryDelaysMs, a bounded
// number of times, and again when its machine connects (retry) or the user
// asks. Its record goes when it is stopped, its machine removed, or it
// becomes an auto forward, which is never kept: it ends when unused.
//
// A disabled forward is kept and ends: it is listed (disabled), never made
// again by restore or retry, and made only when the user enables it (one
// try: a failure leaves it disabled). Stopping it forgets it.
import { Pending } from '../../../backend/plugin-api/async.ts';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import type { ForwardTargetStream as Dialed } from '../../../backend/plugin-api/channels.ts';
import { pipeSocket } from '../../../backend/plugin-api/streams.ts';
import { formatRFC3339 } from '../../../backend/plugin-api/async.ts';
import type { Logger } from '../../../backend/plugin-api/log.ts';
import { inUse, other, type BoundLoopback } from '../../../backend/plugin-api/loopback.ts';
import { Fail } from '../../../backend/plugin-api/errors.ts';

/** Whether a forward expires when idle ('auto') or stays until explicitly
 * stopped, its machine removed, the plugin disabled, or the hub exits
 * ('manual'). */
export type ForwardMode = 'auto' | 'manual';

/** A forward as clients see it: port on machine m is reachable on the hub
 * host's loopback port local. */
export interface Forward {
  m: string;
  port: number;
  local: number;
  mode: ForwardMode;
  label?: string;
  /** RFC 3339, in UTC. */
  created: string;
  connections: number;
}

/** A forward as it is kept: what makes it again. */
export interface SavedForward {
  m: string;
  port: number;
  /** The local port it had, the only one it is made on again. */
  local: number;
  label?: string;
  /** RFC 3339, in UTC. */
  created: string;
  /** The machine's target when the forward was kept: a machine of the
   * same id with another target is another machine. */
  target: string;
  /** The machine's ssh host keys' fingerprints when it was kept (its
   * node's Info.host_keys): a machine none of whose keys is among them is
   * another machine behind the same target. Absent when they were not
   * known (a node of an earlier release, a forward kept before). */
  hostKeys?: string[];
  /** Disabled by the user: not made until enabled. */
  disabled?: true;
}

/** Where the manual forwards are kept (saved.ts: the hub's database). */
export interface ForwardStore {
  list(): SavedForward[];
  put(f: SavedForward): void;
  remove(m: string, port: number): void;
  removeMachine(m: string): void;
}

/** A kept forward that is not made: why, and whether it is tried again by
 * itself. */
export interface Unrestored {
  m: string;
  port: number;
  local: number;
  mode: ForwardMode;
  label?: string;
  created: string;
  /** port_in_use, listen, too_many, unknown_machine, machine_changed; ""
   * before the first try ended. */
  error: string;
  detail?: string;
  attempts: number;
  retrying: boolean;
}

/** A kept forward the user disabled: not made until enabled. */
export interface Disabled {
  m: string;
  port: number;
  local: number;
  label?: string;
  created: string;
}

/** When a kept forward that could not be made is tried again, after each
 * failure in turn; then it waits for its machine to connect or the user. */
export const RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000, 15_000, 30_000, 60_000, 120_000];

/** Identifies a forward that was explicitly stopped. */
export interface StoppedForward {
  m: string;
  port: number;
}

export type { Dialed };

export const MAX_FORWARDS = 32;
export const MAX_CONNS = 128;
export const MAX_LABEL_LEN = 64;
/** Where a privileged port (below 1024) is forwarded when free: 80 on 10080. */
export const PRIVILEGED_OFFSET = 10_000;

/** Strips control and format characters, trims whitespace, and caps at
 * MAX_LABEL_LEN code points. Empty strings normalize to undefined. */
export function sanitizeLabel(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/[\p{Cc}\p{Cf}]/gu, '').trim();
  if (!cleaned) return undefined;
  return Array.from(cleaned).slice(0, MAX_LABEL_LEN).join('');
}

/** The local port a forward of port tries first: the same number, a
 * privileged one PRIVILEGED_OFFSET above it; 0 when it is no port. */
export function preferredLocal(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return 0;
  return port >= 1024 ? port : port + PRIVILEGED_OFFSET;
}

export interface ListenLoopbackOptions {
  /** When true, bind pref strictly (must be 1024..65535) and fail with
   * 409 port_in_use if either loopback address is occupied instead of
   * falling back to an ephemeral port. */
  strict?: boolean;
}

export interface ForwardsOptions {
  /** Connects to port of machine m through its agent; the connection ends
   * with signal. */
  dial: (m: string, port: number, signal: AbortSignal) => Promise<Dialed>;
  logger: Logger;
  now?: () => number;
  maxForwards?: number;
  maxConns?: number;
  /** How often at most the bytes a forward carries are noted as a use. */
  useEveryMs?: number;
  /** Listens on the hub host's loopback (listenLoopback). */
  listen?: (pref: number, opts?: ListenLoopbackOptions) => Promise<Listening>;
  bindLocal?: (port: number, limit: number) => Promise<BoundLoopback>;
  /** Called whenever forwards change; stopped is set only when forwards
   * were explicitly stopped via stop(). */
  onChange?: (rev: number, stopped?: StoppedForward[]) => void;
  /** Keeps the manual forwards; without it nothing is kept. */
  store?: ForwardStore;
  /** The target of machine m as it is now; undefined for a machine that
   * is not there or needs no forward. A kept forward is made again only
   * while it is the target kept with it. */
  identity?: (m: string) => string | undefined;
  /** The fingerprints of machine m's ssh host keys as its node tells them
   * now; undefined while unknown. */
  hostKeys?: (m: string) => string[] | undefined;
  /** RETRY_DELAYS_MS. */
  retryDelaysMs?: readonly number[];
  /** A kept forward was made again. */
  onRestored?: (f: Forward) => void;
}

export interface ForwardChangeOptions {
  local?: number;
  label?: string | null;
  mode?: ForwardMode;
}

type Bound = Listening | BoundLoopback;
function release(bound: Bound) {
  if ('servers' in bound) for (const server of bound.servers) server.close();
  else bound.close();
}

export interface Listening {
  servers: Server[];
  local: number;
}

/** Listens on host and port, a loopback address, with a server of its own. */
function listenOn(host: string, port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const s = createServer({ allowHalfOpen: true });
    s.once('error', reject);
    s.listen({ host, port, ipv6Only: host.includes(':'), exclusive: true }, () => {
      s.off('error', reject);
      resolve(s);
    });
  });
}

/** Listens on the hub host's loopback, on port pref when it is free (so
 * the page's address is the one the service expects), else on one the
 * system picks (unless strict is true, in which case an occupied port
 * fails with 409 port_in_use). The same port is taken on ::1, where
 * "localhost" may lead first: a port whose ::1 side another program holds,
 * or that cannot be taken for any other reason, is not used, since a
 * browser could then reach another program in the forward's stead. Only a
 * host without IPv6 loopback listens on 127.0.0.1 alone. Ports below 1024
 * are the system's to give: never asked for; such a port is tried at
 * PRIVILEGED_OFFSET above it first (80 on 10080), a number the user can
 * tell it by. */
export async function listenLoopback(pref: number, opts?: ListenLoopbackOptions): Promise<Listening> {
  const attempt = async (port: number, strict: boolean): Promise<Listening> => {
    let l4: Server;
    try {
      l4 = await listenOn('127.0.0.1', port);
    } catch (e) {
      if (strict && inUse(e)) throw new Fail('port_in_use', 409, `local port ${port} is already in use`);
      throw e;
    }
    const local = (l4.address() as AddressInfo).port;
    const o = await other(l4.address(), listenOn);
    if (o.other) return { servers: [l4, o.other], local };
    if (o.owned) return { servers: [l4], local };
    l4.close();
    if (strict && inUse(o.err)) throw new Fail('port_in_use', 409, `local port ${port} is already in use`);
    throw o.err ?? new Error("the other loopback address of the port is not this program's");
  };
  return choosePort(pref, !!opts?.strict, attempt);
}

async function choosePort<T>(pref: number, strict: boolean, attempt: (port: number, strict: boolean) => Promise<T>): Promise<T> {
  if (strict) {
    if (!Number.isInteger(pref) || pref < 1024 || pref > 65535) {
      throw new Fail('bad_request', 400, 'local port must be 1024 to 65535');
    }
    return attempt(pref, true);
  }
  const first = preferredLocal(pref);
  if (first) {
    try {
      return await attempt(first, false);
    } catch {
      // another port
    }
  }
  let err: unknown;
  for (let i = 0; i < 5; i++) {
    try {
      return await attempt(0, false);
    } catch (e) {
      err = e;
    }
  }
  throw err;
}

/** Whether a listener's failure may pass: the process or the system is out
 * of descriptors for now, or a connection ended before it was accepted
 * (the runtime accepts again by itself). */
export function temporary(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'EMFILE' || code === 'ENFILE' || code === 'ECONNABORTED' || code === 'ETIMEDOUT';
}

class Entry {
  readonly m: string;
  readonly port: number;
  readonly local: number;
  readonly bound: Bound;
  get servers() {
    return 'servers' in this.bound ? this.bound.servers : [];
  }
  readonly created: Date;
  mode: ForwardMode;
  label?: string;
  /** When the forward was last used (ms). */
  used: number;
  conns = 0;
  readonly sockets = new Set<Socket>();
  /** Ends with the forward: its dials and connections end with it. */
  readonly ac = new AbortController();

  constructor(m: string, port: number, l: Bound, now: number, o: { mode: ForwardMode; label?: string; created?: Date }) {
    this.m = m;
    this.port = port;
    this.local = l.local;
    this.bound = l;
    this.mode = o.mode;
    this.label = o.label;
    this.created = o.created ?? new Date(now);
    this.used = now;
  }

  public(): Forward {
    return {
      m: this.m,
      port: this.port,
      local: this.local,
      mode: this.mode,
      ...(this.label ? { label: this.label } : {}),
      created: formatRFC3339(this.created),
      connections: this.conns,
    };
  }

  /** Ends the listeners and the connections. */
  end(): void {
    this.ac.abort();
    release(this.bound);
    for (const s of this.sockets) s.destroy();
  }
}

const key = (m: string, port: number) => `${m}\n${port}`;

interface PendingForward {
  m: string;
  port: number;
  mode: ForwardMode;
  cancel: AbortController;
  result: Promise<Entry>;
}

/** A kept forward that is not made. */
interface Waiting {
  rec: SavedForward;
  error: string;
  detail?: string;
  attempts: number;
  busy: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

interface PendingRebind {
  m: string;
  port: number;
  cancel: AbortController;
  done: Promise<void>;
}

export class Forwards {
  private readonly o: ForwardsOptions;
  private readonly now: () => number;
  private readonly entries = new Map<string, Entry>();
  /** Forwards being made: a second ask waits for the first. */
  private readonly making = new Map<string, PendingForward>();
  /** Forwards currently rebinding their local port: concurrent ops wait. */
  private readonly rebinding = new Map<string, PendingRebind>();
  /** Kept forwards that are not made, by key. */
  private readonly waiting = new Map<string, Waiting>();
  /** Kept forwards the user disabled, by key: neither made nor waiting. */
  private readonly off = new Map<string, SavedForward>();
  private _rev = 0;
  private closed = false;
  private readonly work = new Pending();

  constructor(o: ForwardsOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
  }

  /** Monotonically increasing revision of the forwards table. */
  get rev(): number {
    return this._rev;
  }

  private notify(stopped?: StoppedForward[]): void {
    this._rev++;
    this.o.onChange?.(this._rev, stopped?.length ? stopped : undefined);
  }

  /** The forward of port on machine m, made if there is none yet; it counts
   * as a use. Fails too_many beyond maxForwards, port_in_use (409) when a
   * requested local port is occupied, listen when no port can be taken. */
  async ensure(m: string, port: number, opts: ForwardChangeOptions = {}): Promise<Forward> {
    const k = key(m, port);
    // One forward per port: a second ask waits for the one being made or
    // rebinding, without yielding a microtask when nothing is in flight so
    // making.set runs synchronously for the first caller.
    while (this.making.has(k) || this.rebinding.has(k)) {
      const pending = this.making.get(k);
      if (pending) {
        await pending.result.catch(() => undefined);
        if (pending.cancel.signal.aborted) throw new Fail('listen', 400, 'the forward was stopped');
        continue;
      }
      const rebind = this.rebinding.get(k);
      if (rebind) await rebind.done.catch(() => undefined);
    }
    const have = this.entries.get(k);
    if (have) {
      const hasMutation = opts.local !== undefined || 'label' in opts || opts.mode !== undefined;
      if (hasMutation) return this.updateExisting(k, have, opts);
      have.used = this.now();
      return have.public();
    }
    const kept = this.waiting.get(k);
    if (kept) return this.revive(k, kept, opts);
    const off = this.off.get(k);
    if (off) return this.enable(off, opts);
    return this.createNew(m, port, {
      local: opts.local,
      label: 'label' in opts ? sanitizeLabel(opts.label) : undefined,
      mode: opts.mode ?? 'auto',
    });
  }

  /** Creates or updates the forward of port on machine m (PUT semantics).
   * When creating without mode, defaults to 'manual'; when updating an
   * existing forward without mode, keeps its current mode. Changing local
   * binds the new port strictly first, swaps on success, and preserves the
   * existing forward unchanged on failure (409 port_in_use). */
  async set(m: string, port: number, opts: ForwardChangeOptions = {}): Promise<Forward> {
    const k = key(m, port);
    while (this.making.has(k) || this.rebinding.has(k)) {
      const pending = this.making.get(k);
      if (pending) {
        await pending.result.catch(() => undefined);
        if (pending.cancel.signal.aborted) throw new Fail('listen', 400, 'the forward was stopped');
        continue;
      }
      const rebind = this.rebinding.get(k);
      if (rebind) await rebind.done.catch(() => undefined);
    }
    const have = this.entries.get(k);
    if (have) return this.updateExisting(k, have, opts);
    const kept = this.waiting.get(k);
    if (kept) return this.revive(k, kept, opts);
    const off = this.off.get(k);
    if (off) return this.enable(off, opts);
    return this.createNew(m, port, {
      local: opts.local,
      label: 'label' in opts ? sanitizeLabel(opts.label) : undefined,
      mode: opts.mode ?? 'manual',
    });
  }

  // ---- Kept forwards ----

  private stored(what: string, fn: (s: ForwardStore) => void): void {
    if (!this.o.store) return;
    try {
      fn(this.o.store);
    } catch (e) {
      this.o.logger(`browser: ${what}: ${(e as Error).message}`);
    }
  }

  /** What keeps forward f as it is now, for the machine it is for now. */
  private record(f: Entry): SavedForward {
    return {
      m: f.m,
      port: f.port,
      local: f.local,
      ...(f.label ? { label: f.label } : {}),
      created: formatRFC3339(f.created),
      target: this.o.identity?.(f.m) ?? '',
      ...this.keysOf(f.m),
    };
  }

  /** Keeps a manual forward as it is now; an auto forward is not kept. */
  private save(f: Entry): void {
    this.stored('keeping a forward', (s) => (f.mode === 'manual' ? s.put(this.record(f)) : s.remove(f.m, f.port)));
  }

  /** The host keys a record keeps of machine m, while they are known. */
  private keysOf(m: string): { hostKeys?: string[] } {
    const keys = this.o.hostKeys?.(m);
    return keys?.length ? { hostKeys: keys } : {};
  }

  private dropWaiting(k: string): boolean {
    const w = this.waiting.get(k);
    if (!w) return false;
    clearTimeout(w.timer);
    this.waiting.delete(k);
    return true;
  }

  /** Makes again the kept forwards that are neither made, waiting nor
   * disabled; lists the disabled ones. */
  restore(): void {
    if (this.closed || !this.o.store) return;
    let recs: SavedForward[] = [];
    this.stored('reading the kept forwards', (s) => {
      recs = s.list();
    });
    let listed = false;
    for (const rec of recs) {
      const k = key(rec.m, rec.port);
      if (this.entries.has(k) || this.making.has(k) || this.waiting.has(k) || this.off.has(k)) continue;
      if (rec.disabled) {
        this.off.set(k, rec);
        listed = true;
        continue;
      }
      this.waiting.set(k, { rec, error: '', attempts: 0, busy: false });
      void this.work.track(this.attempt(k));
    }
    if (listed) this.notify();
  }

  /** Tries the kept forwards of machine m that are not made once more,
   * with their tries counted anew: the machine connected. */
  retry(m: string): void {
    for (const [k, w] of this.waiting) {
      if (w.rec.m !== m || w.busy) continue;
      w.attempts = 0;
      void this.work.track(this.attempt(k));
    }
  }

  /** The kept forwards that are not made, by machine and port. */
  unrestored(): Unrestored[] {
    return [...this.waiting.values()]
      .sort((a, b) => (a.rec.m !== b.rec.m ? (a.rec.m < b.rec.m ? -1 : 1) : a.rec.port - b.rec.port))
      .map((w) => ({
        m: w.rec.m,
        port: w.rec.port,
        local: w.rec.local,
        mode: 'manual' as const,
        ...(w.rec.label ? { label: w.rec.label } : {}),
        created: w.rec.created,
        error: w.error,
        ...(w.detail ? { detail: w.detail } : {}),
        attempts: w.attempts,
        retrying: w.busy || w.timer !== undefined,
      }));
  }

  /** The kept forwards the user disabled, by machine and port. */
  disabled(): Disabled[] {
    return [...this.off.values()]
      .sort((a, b) => (a.m !== b.m ? (a.m < b.m ? -1 : 1) : a.port - b.port))
      .map((r) => ({
        m: r.m,
        port: r.port,
        local: r.local,
        ...(r.label ? { label: r.label } : {}),
        created: r.created,
      }));
  }

  /** Why a kept forward is not for the machine of its id as it is now. */
  private stranger(rec: SavedForward): Fail | undefined {
    if (!this.o.identity) return undefined;
    const now = this.o.identity(rec.m);
    if (now === undefined) return new Fail('unknown_machine', 404, 'the machine of the forward is not there');
    if (now !== rec.target) return new Fail('machine_changed', 409, 'the machine has another target than when the forward was kept');
    // The same target may lead elsewhere (another address behind a name,
    // an alias changed): with both sides' keys known, none in common is
    // another machine. Unknown on either side, the target decides.
    const keys = this.o.hostKeys?.(rec.m);
    if (rec.hostKeys?.length && keys?.length && !keys.some((k) => rec.hostKeys!.includes(k)))
      return new Fail('machine_changed', 409, "the machine's host keys are not those it had when the forward was kept");
    return undefined;
  }

  /** One try of a kept forward: on the local port it had, for the machine
   * it was kept for. A failure stays with the record, which is tried again
   * after the next delay while there is one. */
  private async attempt(k: string): Promise<void> {
    const w = this.waiting.get(k);
    if (!w || w.busy || this.closed) return;
    clearTimeout(w.timer);
    w.timer = undefined;
    w.busy = true;
    let err: unknown;
    try {
      const not = this.stranger(w.rec);
      if (not) throw not;
      const created = new Date(w.rec.created);
      const f = await this.createNew(w.rec.m, w.rec.port, {
        local: w.rec.local,
        label: w.rec.label,
        mode: 'manual',
        ...(Number.isNaN(created.getTime()) ? {} : { created }),
      });
      this.o.onRestored?.(f);
      return;
    } catch (e) {
      err = e;
    } finally {
      w.busy = false;
    }
    // Stopped or forgotten meanwhile: nothing to note.
    if (this.waiting.get(k) !== w || this.closed) return;
    this.failed(w, k, err, true);
  }

  private failed(w: Waiting, k: string, err: unknown, counted: boolean): void {
    w.error = err instanceof Fail ? err.code : 'listen';
    w.detail = err instanceof Error ? err.message : String(err);
    if (counted) w.attempts++;
    const delays = this.o.retryDelaysMs ?? RETRY_DELAYS_MS;
    // Another machine under the id is no failure that passes.
    const delay = w.error === 'machine_changed' ? undefined : delays[w.attempts - 1];
    clearTimeout(w.timer);
    w.timer = undefined;
    if (delay !== undefined) {
      w.timer = setTimeout(() => {
        w.timer = undefined;
        void this.work.track(this.attempt(k));
      }, delay);
      w.timer.unref?.();
    }
    this.notify();
  }

  /** The user asks for a kept forward that is not made: as it was kept
   * unless opts say otherwise, so on the local port it had. A failure
   * stays with the record. */
  private async revive(k: string, w: Waiting, opts: ForwardChangeOptions): Promise<Forward> {
    clearTimeout(w.timer);
    w.timer = undefined;
    w.busy = true;
    const created = new Date(w.rec.created);
    try {
      return await this.createNew(w.rec.m, w.rec.port, {
        local: opts.local ?? w.rec.local,
        label: 'label' in opts ? sanitizeLabel(opts.label) : w.rec.label,
        mode: opts.mode ?? 'manual',
        ...(Number.isNaN(created.getTime()) ? {} : { created }),
      });
    } catch (e) {
      w.busy = false;
      if (this.waiting.get(k) === w && !this.closed) this.failed(w, k, e, false);
      throw e;
    } finally {
      w.busy = false;
    }
  }

  /** The user enables a disabled forward: one try, as it was kept unless
   * opts say otherwise, so on the local port it had. A failure leaves it
   * disabled. */
  private enable(rec: SavedForward, opts: ForwardChangeOptions): Promise<Forward> {
    const created = new Date(rec.created);
    return this.createNew(rec.m, rec.port, {
      local: opts.local ?? rec.local,
      label: 'label' in opts ? sanitizeLabel(opts.label) : rec.label,
      mode: opts.mode ?? 'manual',
      ...(Number.isNaN(created.getTime()) ? {} : { created }),
    });
  }

  private async bind(pref: number, strict: boolean): Promise<Bound> {
    if (strict && (!Number.isInteger(pref) || pref < 1024 || pref > 65535)) {
      throw new Fail('bad_request', 400, 'local port must be 1024 to 65535');
    }
    try {
      const { bindLocal } = this.o;
      if (bindLocal) return await choosePort(pref, strict, (port) => bindLocal(port, this.o.maxConns ?? MAX_CONNS));
      return await (this.o.listen ?? listenLoopback)(pref, strict ? { strict: true } : undefined);
    } catch (e) {
      if (e instanceof Fail) throw e;
      if (strict && inUse(e)) throw new Fail('port_in_use', 409, `local port ${pref} is already in use`);
      const said = e instanceof Error ? e.message : String(e);
      throw new Fail('listen', 400, said, { detail: said });
    }
  }

  private attach(f: Entry): Error | undefined {
    // A failure that passes is the runtime's to retry; any other ends the
    // forward, which would else stay listed with a listener nobody serves.
    let live = false;
    let early: Error | undefined;
    const failed = (err: Error) => {
      if (temporary(err)) return;
      if (!live) {
        early = err;
        return;
      }
      const k = key(f.m, f.port);
      if (this.entries.get(k) !== f) return;
      // A kept forward stays listed, not made, and is tried again.
      const kept = f.mode === 'manual' && !!this.o.store && !this.closed;
      this.closeWhere((x) => x === f, { silent: kept });
      this.o.logger(`browser: the forward of port ${f.port} of ${f.m} ended: ${err.message}`);
      if (!kept) return;
      const w: Waiting = {
        rec: this.record(f),
        error: '',
        attempts: 0,
        busy: false,
      };
      this.waiting.set(k, w);
      this.failed(w, k, new Fail('listen', 400, err.message), true);
    };
    if ('servers' in f.bound) {
      for (const s of f.servers) {
        s.on('connection', (sock) => this.accept(f, sock));
        s.on('error', failed);
      }
    } else {
      f.bound.attach({
        failed,
        dial: () => this.work.track(this.dialLocal(f)),
        update: (connections, idleMs) => {
          f.conns = connections;
          f.used = Math.max(f.used, this.now() - idleMs);
        },
      });
    }
    live = true;
    return early;
  }

  private async dialLocal(f: Entry) {
    // The native listener also retires the pending socket after 30 seconds.
    const signal = AbortSignal.any([f.ac.signal, AbortSignal.timeout(30_000)]);
    signal.throwIfAborted();
    const target = await this.o.dial(f.m, f.port, signal);
    try {
      signal.throwIfAborted();
      return (await target.takeNativeSplice?.()) ?? null;
    } finally {
      target.close();
    }
  }

  private async createNew(
    m: string,
    port: number,
    o: { local?: number; label?: string; mode: ForwardMode; created?: Date },
  ): Promise<Forward> {
    const k = key(m, port);
    if (this.closed) throw new Fail('listen', 400, 'the hub is stopping');
    const max = this.o.maxForwards ?? MAX_FORWARDS;
    // Each forward has one place, made, being made, or kept and not made
    // (disabled or not), by its key: one being made again is in two of
    // these, and this one's own place is the one it takes.
    const held = new Set([...this.entries.keys(), ...this.making.keys(), ...this.waiting.keys(), ...this.off.keys()]);
    held.delete(k);
    if (held.size >= max) throw new Fail('too_many', 400, `at most ${max} forwards`);
    if (o.local !== undefined && (!Number.isInteger(o.local) || o.local < 1024 || o.local > 65535)) {
      throw new Fail('bad_request', 400, 'local port must be 1024 to 65535');
    }
    const cancel = new AbortController();
    const result = this.make(m, port, cancel.signal, o);
    this.making.set(k, { m, port, mode: o.mode, cancel, result });
    try {
      const entry = await result;
      if (cancel.signal.aborted) throw new Fail('listen', 400, 'the forward was stopped');
      return entry.public();
    } finally {
      this.making.delete(k);
    }
  }

  private async make(
    m: string,
    port: number,
    signal: AbortSignal,
    o: { local?: number; label?: string; mode: ForwardMode; created?: Date },
  ): Promise<Entry> {
    const strict = o.local !== undefined;
    const l = await this.bind(o.local ?? port, strict);
    if (signal.aborted) {
      release(l);
      throw new Fail('listen', 400, 'the forward was stopped');
    }
    const f = new Entry(m, port, l, this.now(), {
      mode: o.mode,
      label: o.label,
      created: o.created,
    });
    const early = this.attach(f);
    if (early) {
      f.end();
      throw new Fail('listen', 400, early.message, { detail: early.message });
    }
    this.entries.set(key(m, port), f);
    this.dropWaiting(key(m, port));
    this.off.delete(key(m, port));
    this.save(f);
    this.notify();
    return f;
  }

  private async updateExisting(k: string, have: Entry, opts: ForwardChangeOptions): Promise<Forward> {
    const nextMode = opts.mode ?? have.mode;
    const nextLabel = 'label' in opts ? sanitizeLabel(opts.label) : have.label;
    if (opts.local !== undefined && opts.local !== have.local) {
      if (!Number.isInteger(opts.local) || opts.local < 1024 || opts.local > 65535) {
        throw new Fail('bad_request', 400, 'local port must be 1024 to 65535');
      }
      const cancel = new AbortController();
      const { promise: done, resolve: finish } = Promise.withResolvers<void>();
      this.rebinding.set(k, { m: have.m, port: have.port, cancel, done });
      try {
        // Bind the new local port first; if this fails, the existing forward
        // stays intact and serving on its old local port.
        const l = await this.bind(opts.local, true);
        if (this.closed || cancel.signal.aborted || have.ac.signal.aborted || this.entries.get(k) !== have) {
          release(l);
          throw new Fail('listen', 400, 'the forward was stopped');
        }
        const next = new Entry(have.m, have.port, l, this.now(), {
          mode: nextMode,
          label: nextLabel,
          created: have.created,
        });
        const early = this.attach(next);
        if (early) {
          next.end();
          throw new Fail('listen', 400, early.message, { detail: early.message });
        }
        this.entries.set(k, next);
        have.end();
        this.save(next);
        this.notify();
        return next.public();
      } finally {
        this.rebinding.delete(k);
        finish();
      }
    }
    const changed = nextMode !== have.mode || nextLabel !== have.label;
    have.mode = nextMode;
    have.label = nextLabel;
    have.used = this.now();
    if (changed) {
      this.save(have);
      this.notify();
    }
    return have.public();
  }

  /** The forwards, by machine and port. */
  list(): Forward[] {
    return [...this.entries.values()].sort((a, b) => (a.m !== b.m ? (a.m < b.m ? -1 : 1) : a.port - b.port)).map((f) => f.public());
  }

  /** Ends the forwards match picks, the kept ones that are not made
   * (disabled or not) among them; how many. With forget their records go
   * too: else a kept forward is listed again by the next restore. */
  closeWhere(
    match: (f: { m: string; port: number; mode?: ForwardMode; used?: number }) => boolean,
    opts?: { explicit?: boolean; silent?: boolean; forget?: boolean },
  ): number {
    const removed = new Map<string, StoppedForward>();
    for (const [k, pending] of this.making) {
      if (!pending.cancel.signal.aborted && match(pending)) {
        pending.cancel.abort();
        if (!this.entries.has(k)) removed.set(k, { m: pending.m, port: pending.port });
      }
    }
    for (const [, rebind] of this.rebinding) {
      if (!rebind.cancel.signal.aborted && match(rebind)) {
        rebind.cancel.abort();
      }
    }
    const gone = [...this.entries].filter(([, f]) => match(f));
    for (const [k, f] of gone) {
      this.entries.delete(k);
      f.end();
      removed.set(k, { m: f.m, port: f.port });
    }
    for (const [k, w] of [...this.waiting]) {
      if (!match({ m: w.rec.m, port: w.rec.port, mode: 'manual' })) continue;
      this.dropWaiting(k);
      removed.set(k, { m: w.rec.m, port: w.rec.port });
    }
    for (const [k, r] of [...this.off]) {
      if (!match({ m: r.m, port: r.port, mode: 'manual' })) continue;
      this.off.delete(k);
      removed.set(k, { m: r.m, port: r.port });
    }
    if (opts?.forget) {
      for (const f of removed.values()) this.stored('forgetting a forward', (s) => s.remove(f.m, f.port));
    }
    const total = removed.size;
    if (total > 0 && !opts?.silent && !this.closed) {
      this.notify(opts?.explicit ? [...removed.values()] : undefined);
    }
    return total;
  }

  /** Ends the forward of port on machine m and forgets it, made, kept or
   * disabled; whether there was one. */
  stop(m: string, port: number): boolean {
    return (
      this.closeWhere((f) => f.m === m && f.port === port, {
        explicit: true,
        forget: true,
      }) > 0
    );
  }

  /** Disables the forward of port on machine m, made or kept: it ends and
   * stays kept, made again only when enabled (ensure, set). An auto forward
   * disabled is kept from then on. Whether there was one. */
  disable(m: string, port: number): boolean {
    const k = key(m, port);
    if (this.closed) return false;
    const have = this.entries.get(k);
    const rec = have ? this.record(have) : (this.waiting.get(k)?.rec ?? this.off.get(k));
    if (!rec) return false;
    // Ends what is made, being made (an enable too) or tried.
    this.closeWhere((f) => f.m === m && f.port === port, { silent: true });
    const off: SavedForward = { ...rec, disabled: true };
    this.off.set(k, off);
    this.stored('disabling a forward', (s) => s.put(off));
    this.notify([{ m, port }]);
    return true;
  }

  /** Ends the forwards of machine m, which was removed, and forgets the
   * kept ones, made or not (the feature may be off). */
  forget(m: string): number {
    const n = this.closeWhere((f) => f.m === m, { forget: true });
    this.stored('forgetting a machine', (s) => s.removeMachine(m));
    return n;
  }

  /** Ends the auto forwards unused for idleMs (0: none), and all forwards
   * (manual and disabled included) while off; the kept ones stay kept, for
   * restore.
   * Manual forwards are exempt from idleMs.
   * A forward's open connections do not keep it: one that carried nothing
   * for that long ends with it, so a program that holds a connection open
   * cannot keep a way into the machine. */
  reap(idleMs: number, off = false): number {
    const now = this.now();
    return this.closeWhere((f) => off || (f.mode !== 'manual' && idleMs > 0 && f.used !== undefined && now - f.used > idleMs));
  }

  /** Ends every forward and makes no more; the kept ones stay kept. */
  async close(): Promise<void> {
    this.closed = true;
    this.closeWhere(() => true, { silent: true });
    await this.work.idle();
  }

  /** The forward of port on machine m, for tests. */
  entry(
    m: string,
    port: number,
  ):
    | {
        readonly used: number;
        readonly conns: number;
        readonly servers: Server[];
        readonly mode: ForwardMode;
        readonly label?: string;
      }
    | undefined {
    return this.entries.get(key(m, port));
  }

  private accept(f: Entry, sock: Socket): void {
    if (f.ac.signal.aborted || f.conns >= (this.o.maxConns ?? MAX_CONNS)) {
      sock.destroy();
      return;
    }
    f.conns++;
    f.used = this.now();
    f.sockets.add(sock);
    sock.once('close', () => {
      f.conns--;
      f.sockets.delete(sock);
    });
    sock.on('error', () => {});
    void this.work.track(this.carry(f, sock));
  }

  /** Connects sock to the forward's port on its machine and copies both
   * ways until both directions finish, or the forward does. */
  private async carry(f: Entry, sock: Socket): Promise<void> {
    let d: Dialed;
    try {
      d = await this.o.dial(f.m, f.port, f.ac.signal);
    } catch {
      sock.destroy();
      return;
    }
    if (sock.destroyed) return d.close();
    // Bytes carried are a use of the forward, noted at most every
    // useEveryMs: a clock reading and a comparison for a chunk.
    const every = this.o.useEveryMs ?? 1000;
    const note = () => {
      const now = this.now();
      if (now - f.used >= every) f.used = now;
    };
    await pipeSocket(sock, d.readable, d.writable, note);
    d.close();
  }
}
