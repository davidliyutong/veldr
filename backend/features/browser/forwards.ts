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
// its connections end with it. All forwards live in memory only. At most
// maxForwards forwards, maxConns connections each.
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import type { Readable, Writable } from 'node:stream';
import { formatRFC3339 } from '#shared/lib/times.ts';
import type { Logger } from '#shared/lib/log.ts';
import { inUse, other } from '#shared/host/loopback.ts';
import { Fail } from '#kernel/fail.ts';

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

/** Identifies a forward that was explicitly stopped. */
export interface StoppedForward {
  m: string;
  port: number;
}

/** A connection to a machine's port: what its agent sends comes from
 * readable, what is written to writable goes there; close ends it. */
export interface Dialed {
  readable: Readable;
  writable: Writable;
  close(): void;
}

export const MAX_FORWARDS = 32;
export const MAX_CONNS = 128;
export const MAX_LABEL_LEN = 64;

/** Strips control and format characters, trims whitespace, and caps at
 * MAX_LABEL_LEN code points. Empty strings normalize to undefined. */
export function sanitizeLabel(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/[\p{Cc}\p{Cf}]/gu, '').trim();
  if (!cleaned) return undefined;
  return Array.from(cleaned).slice(0, MAX_LABEL_LEN).join('');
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
  /** Called whenever forwards change; stopped is set only when forwards
   * were explicitly stopped via stop(). */
  onChange?: (rev: number, stopped?: StoppedForward[]) => void;
}

export interface ForwardChangeOptions {
  local?: number;
  label?: string | null;
  mode?: ForwardMode;
}

export interface Listening {
  servers: Server[];
  local: number;
}

/** Listens on host and port, a loopback address, with a server of its own. */
function listenOn(host: string, port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const s = createServer({ pauseOnConnect: false });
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
 * are the system's to give: never asked for. */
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
  if (opts?.strict) {
    if (!Number.isInteger(pref) || pref < 1024 || pref > 65535) {
      throw new Fail('bad_request', 400, 'local port must be 1024 to 65535');
    }
    return attempt(pref, true);
  }
  if (pref >= 1024) {
    try {
      return await attempt(pref, false);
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
  readonly servers: Server[];
  readonly created: Date;
  mode: ForwardMode;
  label?: string;
  /** When the forward was last used (ms). */
  used: number;
  conns = 0;
  readonly sockets = new Set<Socket>();
  /** Ends with the forward: its dials and connections end with it. */
  readonly ac = new AbortController();

  constructor(m: string, port: number, l: Listening, now: number, o: { mode: ForwardMode; label?: string; created?: Date }) {
    this.m = m;
    this.port = port;
    this.local = l.local;
    this.servers = l.servers;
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
    for (const s of this.servers) s.close();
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
  private _rev = 0;
  private closed = false;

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
    return this.createNew(m, port, {
      local: opts.local,
      label: 'label' in opts ? sanitizeLabel(opts.label) : undefined,
      mode: opts.mode ?? 'manual',
    });
  }

  private async bind(pref: number, strict: boolean): Promise<Listening> {
    if (strict && (!Number.isInteger(pref) || pref < 1024 || pref > 65535)) {
      throw new Fail('bad_request', 400, 'local port must be 1024 to 65535');
    }
    try {
      return await (this.o.listen ?? listenLoopback)(pref, strict ? { strict: true } : undefined);
    } catch (e) {
      if (e instanceof Fail) throw e;
      if (strict && inUse(e)) throw new Fail('port_in_use', 409, `local port ${pref} is already in use`);
      const said = e instanceof Error ? e.message : String(e);
      throw new Fail('listen', 400, said, { detail: said });
    }
  }

  private attach(f: Entry): void {
    for (const s of f.servers) {
      s.on('connection', (sock) => this.accept(f, sock));
      // A failure that passes is the runtime's to retry; any other ends the
      // forward, which would else stay listed with a listener nobody serves.
      s.on('error', (err) => {
        if (temporary(err)) return;
        if (this.closeWhere((x) => x === f) > 0) this.o.logger(`browser: the forward of port ${f.port} of ${f.m} ended: ${err.message}`);
      });
    }
  }

  private async createNew(m: string, port: number, o: { local?: number; label?: string; mode: ForwardMode }): Promise<Forward> {
    const k = key(m, port);
    if (this.closed) throw new Fail('listen', 400, 'the hub is stopping');
    const max = this.o.maxForwards ?? MAX_FORWARDS;
    if (this.entries.size + this.making.size >= max) throw new Fail('too_many', 400, `at most ${max} forwards`);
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
    o: { local?: number; label?: string; mode: ForwardMode },
  ): Promise<Entry> {
    const strict = o.local !== undefined;
    const l = await this.bind(o.local ?? port, strict);
    if (signal.aborted) {
      for (const s of l.servers) s.close();
      throw new Fail('listen', 400, 'the forward was stopped');
    }
    const f = new Entry(m, port, l, this.now(), { mode: o.mode, label: o.label });
    this.entries.set(key(m, port), f);
    this.attach(f);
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
      let finish!: () => void;
      const done = new Promise<void>((r) => {
        finish = r;
      });
      this.rebinding.set(k, { m: have.m, port: have.port, cancel, done });
      try {
        // Bind the new local port first; if this fails, the existing forward
        // stays intact and serving on its old local port.
        const l = await this.bind(opts.local, true);
        if (this.closed || cancel.signal.aborted || have.ac.signal.aborted || this.entries.get(k) !== have) {
          for (const s of l.servers) s.close();
          throw new Fail('listen', 400, 'the forward was stopped');
        }
        const next = new Entry(have.m, have.port, l, this.now(), {
          mode: nextMode,
          label: nextLabel,
          created: have.created,
        });
        this.entries.set(k, next);
        this.attach(next);
        have.end();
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
    if (changed) this.notify();
    return have.public();
  }

  /** The forwards, by machine and port. */
  list(): Forward[] {
    return [...this.entries.values()].sort((a, b) => (a.m !== b.m ? (a.m < b.m ? -1 : 1) : a.port - b.port)).map((f) => f.public());
  }

  /** Ends the forwards match picks; how many. */
  closeWhere(
    match: (f: { m: string; port: number; mode?: ForwardMode; used?: number }) => boolean,
    opts?: { explicit?: boolean; silent?: boolean },
  ): number {
    const removed = new Map<string, StoppedForward>();
    let cancelled = 0;
    for (const [k, pending] of this.making) {
      if (!pending.cancel.signal.aborted && match(pending)) {
        pending.cancel.abort();
        if (!this.entries.has(k)) {
          cancelled++;
          removed.set(k, { m: pending.m, port: pending.port });
        }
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
    const total = gone.length + cancelled;
    if (total > 0 && !opts?.silent && !this.closed) {
      this.notify(opts?.explicit ? [...removed.values()] : undefined);
    }
    return total;
  }

  /** Ends the forward of port on machine m; whether there was one. */
  stop(m: string, port: number): boolean {
    return this.closeWhere((f) => f.m === m && f.port === port, { explicit: true }) > 0;
  }

  /** Ends the auto forwards unused for idleMs (0: none), and all forwards
   * (manual included) while off. Manual forwards are exempt from idleMs.
   * A forward's open connections do not keep it: one that carried nothing
   * for that long ends with it, so a program that holds a connection open
   * cannot keep a way into the machine. */
  reap(idleMs: number, off = false): number {
    const now = this.now();
    return this.closeWhere((f) => off || (f.mode !== 'manual' && idleMs > 0 && f.used !== undefined && now - f.used > idleMs));
  }

  /** Ends every forward and makes no more. */
  close(): void {
    this.closed = true;
    this.closeWhere(() => true, { silent: true });
  }

  /** The forward of port on machine m, for tests. */
  entry(
    m: string,
    port: number,
  ):
    | { readonly used: number; readonly conns: number; readonly servers: Server[]; readonly mode: ForwardMode; readonly label?: string }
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
    void this.carry(f, sock);
  }

  /** Connects sock to the forward's port on its machine and copies both
   * ways until either side ends, or the forward does. */
  private async carry(f: Entry, sock: Socket): Promise<void> {
    let d: Dialed;
    try {
      d = await this.o.dial(f.m, f.port, f.ac.signal);
    } catch {
      sock.destroy();
      return;
    }
    if (sock.destroyed) return d.close();
    let done = false;
    const end = () => {
      if (done) return;
      done = true;
      sock.destroy();
      d.close();
    };
    // Bytes carried are a use of the forward, noted at most every
    // useEveryMs: a clock reading and a comparison for a chunk.
    const every = this.o.useEveryMs ?? 1000;
    const note = () => {
      const now = this.now();
      if (now - f.used >= every) f.used = now;
    };
    for (const s of [sock, d.readable, d.writable]) s.on('error', end).once('close', end);
    sock.once('end', end);
    d.readable.once('end', end);
    sock.on('data', note);
    d.readable.on('data', note);
    sock.pipe(d.writable, { end: false });
    d.readable.pipe(sock, { end: false });
  }
}
