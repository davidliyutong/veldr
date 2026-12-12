// A machine's backend: the hub's connection to the machine's terminal
// core, shared by the clients that subscribed to the machine. The first
// subscriber starts it; it brings the terminal core up (lifecycle.ts),
// dials it through the agent (op hc-api), keeps its terminal records as
// the events describe them and passes the events on to the subscribers;
// it retries with backoff after a failure, at once when its machine
// connects, and closes its connection idleMs after its last subscriber
// left (the terminal core and its programs keep running). The hub itself
// may hold a backend (setHeld: its agents are observed for its remote
// devices, Switchboard.observe), and a client may subscribe passively (a
// phone reading the layouts of its home list): either way, without a
// subscriber that is not passive, the backend keeps its connection but
// connects only to a terminal core that runs and starts none; it tells
// passive subscribers that none runs (no_core, with a snapshot of no
// terminals) and nobody else why it has no connection.
import type { Duplex } from 'node:stream';
import type { Logger } from '#shared/lib/log.ts';
import { defaultRedactor } from '#shared/lib/redact.ts';
import { retryDelay } from '#shared/lib/wait.ts';
import { isChatHostName, Op, type CoreChoice, type CoreKind } from '#shared/proto/agentproto/index.ts';
import {
  Conn,
  coreKindOf,
  type CoreInfo,
  type Events,
  type Hello,
  type Notification,
  type Stream,
  type Subscribed,
} from '#shared/proto/hc/index.ts';
import { pairDuplex } from '#shared/proto/yamux.ts';
import type { Machine } from '#kernel/machines/machine.ts';
import type { Machines } from '#kernel/machines/manager.ts';
import type { HCState } from '#kernel/machines/spec.ts';
import { Agents, followAgents, type AgentHost } from './agents.ts';
import { ensure, hcAction, hcStatus, online, type EnsureResult, type LifecycleDeps } from './lifecycle.ts';
import { Code, type BackendState } from './messages.ts';
import {
  cleanForeground,
  cleanRecord,
  hiddenRecord,
  indexTerminals,
  isObject,
  localName,
  otherMachine,
  visibleList,
  type Rec,
} from './records.ts';
import type { Timing } from './timing.ts';

/** A client's stream of a terminal, as its backend sees it. */
export interface ClientStream {
  readonly stream: Stream;
  /** The machine it was attached on, and its terminal's address. */
  readonly machine: string;
  readonly terminal: string;
  /** The client's last focus report for it. */
  readonly focused: boolean;
}

/** A client that subscribed to the machine. */
export interface Subscriber {
  /** Sends a text message. */
  send(text: string): void;
  /** Its streams. */
  streams(): Iterable<ClientStream>;
  /** The backend was dropped (its machine was removed): the client no
   * longer follows it. */
  dropped(machine: string, b: Backend): void;
}

export interface BackendDeps extends LifecycleDeps {
  machines: Machines;
  logger: Logger;
  /** Whether the machines resolve the sessions of the agents in their
   * terminals. */
  sessions: () => boolean;
  onSessionsChange: (changed: () => void) => () => void;
  /** Told whether the machine's terminal core is ready, at each state. */
  onReady?: (m: Machine, ready: boolean) => void;
  /** Told that a document of the machine's terminal core changed (its
   * name), or, without a name, that any may have: the connection that
   * follows the core's events came, went or missed some. */
  onDoc?: (machine: string, name?: string) => void;
  /** The terminal core a machine's setting asks for when none runs. */
  coreChoice?: (m: Machine) => CoreChoice;
  timing: Timing;
  /** Ends every backend: the hub stops. */
  signal: AbortSignal;
}

/** A document of machine m's terminal core (doc.get's answer), read over a
 * connection of its own that ends with the read: it starts no core and fails
 * when none runs. */
export async function readDocOnce(m: Machine, name: string, signal: AbortSignal, timeoutMs: number): Promise<unknown> {
  const { conn } = await m.open({ op: Op.HCAPI }, { signal, timeoutMs });
  const rest = conn.reader.release();
  const rw = rest === conn.stream ? conn.stream : pairDuplex(rest, conn.stream);
  const { conn: hc } = await Conn.dial(rw, signal);
  try {
    return await hc.call('doc.get', { name }, { signal });
  } finally {
    hc.close();
  }
}

/** Why a terminal a client names is none of the clients': a hidden one
 * (also the name kept for the chat host, whether one runs or not), or one
 * of another machine — the terminal core's own machines are the hub's,
 * each with a terminal core of its own, and a client reaches none through
 * another's. */
export class NotClients extends Error {
  readonly reason: 'hidden' | 'machine';

  constructor(reason: 'hidden' | 'machine') {
    super(reason === 'hidden' ? 'a hidden terminal' : 'a terminal of another machine');
    this.reason = reason;
  }
}

/** Why a backend that only the hub or passive subscribers follow has no
 * connection: no terminal core runs, and none is started for them. Told to
 * passive subscribers only: any other has one started. */
const NO_CORE = Code.NoCore;

/** A wait that wake() or an abort ends early; a wake while nobody waits
 * ends the next wait at once. */
class Wake {
  private pending = false;
  private wakeUp: (() => void) | null = null;

  wake(): void {
    if (this.wakeUp) this.wakeUp();
    else this.pending = true;
  }

  until(ms: number, signal: AbortSignal): Promise<'woken' | 'timeout' | 'aborted'> {
    if (signal.aborted) return Promise.resolve('aborted');
    if (this.pending) {
      this.pending = false;
      return Promise.resolve('woken');
    }
    return new Promise((resolve) => {
      const done = (why: 'woken' | 'timeout' | 'aborted') => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        this.wakeUp = null;
        resolve(why);
      };
      const timer = ms === Infinity ? undefined : setTimeout(() => done('timeout'), ms);
      const onAbort = () => done('aborted');
      signal.addEventListener('abort', onAbort, { once: true });
      this.wakeUp = () => done('woken');
    });
  }
}

export class Backend implements AgentHost {
  readonly id: string;
  readonly agents: Agents;
  /** The terminal core was stopped from the UI: the backend starts none
   * until it is started again, or until the backend starts anew. */
  stopped = false;

  private state: BackendState = 'starting';
  private code = '';
  private detail = '';
  private version = '';
  private kind: CoreKind | '' = '';
  /** The machine was removed: the backend publishes nothing more (a machine
   * added again under the same id has a backend of its own). */
  private gone = false;
  private conn: Conn | null = null;
  private coreOps: Promise<unknown> = Promise.resolve();
  /** Counts the connections that became ready, so that what one started
   * (its agent detection) changes nothing of the next. */
  private generation = 0;
  /** How the terminal core calls itself: an address may say its id or its
   * name before a terminal of its own ("box/t7"). */
  private core: CoreInfo = { id: '', name: '' };
  /** The clients' terminals by address, as the core reports them. */
  private terms = new Map<string, Rec>();
  /** The addresses of the hidden terminals, which are not in terms. */
  private hidden = new Set<string>();
  private readonly subs = new Set<Subscriber>();
  /** The subscribers that follow the machine only while a terminal core
   * runs (sub with passive): the backend starts none for them. */
  private readonly passive = new Set<Subscriber>();
  /** typing counts, by terminal, the clients' streams that set its size
   * (the ones not observing). parked is the stream of the last of them to
   * leave, kept attached and unread until the next one has attached or the
   * terminal ends: herdr-core gives a terminal without such a viewer its
   * headless size, and a full-screen program would lay itself out for that
   * whenever no page shows it. Both are of the connection now. */
  private readonly typing = new Map<string, number>();
  private readonly parked = new Map<string, Stream>();
  /** The clients' streams attached through the backend, which end when
   * their terminal becomes hidden. */
  private readonly tracked = new Set<ClientStream>();
  /** The running connection loop; null while the backend rests. */
  private run: AbortController | null = null;
  /** The hub holds the backend (setHeld). */
  private held = false;
  /** The connection's terminal core was brought up as a subscriber's is
   * (lifecycle.ensure); one the backend connected to while only held was
   * not, and is once a client subscribes. */
  private ensured = false;
  private readonly wakeup = new Wake();
  private idle: ReturnType<typeof setTimeout> | undefined;
  private readonly d: BackendDeps;

  constructor(id: string, d: BackendDeps) {
    this.id = id;
    this.d = d;
    this.agents = new Agents(this, { timing: d.timing });
  }

  /** How the terminal core calls itself (its hello's core). */
  coreInfo(): CoreInfo {
    return { ...this.core };
  }

  /** The connection while the backend is ready. */
  connection(): Conn | null {
    return this.conn;
  }

  // AgentHost

  record(addr: string): Rec | undefined {
    return this.terms.get(addr);
  }

  isHidden(addr: string): boolean {
    return this.hidden.has(addr);
  }

  focused(addr: string): boolean {
    for (const c of this.subs) for (const ts of c.streams()) if (ts.machine === this.id && ts.terminal === addr && ts.focused) return true;
    return false;
  }

  label(addr: string, labels: Record<string, string>): void {
    const conn = this.conn;
    if (!conn) return;
    conn
      .call('terminal.label', { labels, terminal: addr }, { signal: AbortSignal.timeout(this.d.timing.labelMs) })
      .catch((e: Error) => this.d.logger(`term ${this.id}: label ${addr} seen: ${e.message}`));
  }

  broadcast(msg: object): void {
    if (this.subs.size === 0) return;
    const text = JSON.stringify(msg);
    for (const c of this.subs) c.send(text);
  }

  notify(data: object): void {
    this.d.machines.publishAgent({ m: this.id, data });
  }

  // Subscribers

  private stateMsg(): object {
    return {
      t: 'backend',
      m: this.id,
      state: this.state,
      code: this.code,
      ...(this.detail ? { detail: this.detail } : {}),
      version: this.version,
      ...(this.kind ? { kind: this.kind } : {}),
    };
  }

  private snapshotMsg(): object {
    return { t: 'snapshot', m: this.id, terminals: [...this.terms.values()] };
  }

  /** The subscribers that are not passive. */
  private active(): number {
    return this.subs.size - this.passive.size;
  }

  /** Whether the backend tells passive subscribers that no terminal core
   * runs. */
  private coreless(): boolean {
    return this.state === 'error' && this.code === NO_CORE;
  }

  /** Adds c and tells it the backend's state and, when it is ready (or no
   * core runs, to a passive one), its terminals. The first subscriber that
   * is not passive starts the backend, or has the terminal core of a
   * backend that only the hub or passive subscribers followed brought up; a
   * passive one starts a backend that connects only to a core that runs,
   * and has one that waits for a core ask again now. A passive subscriber
   * that subscribes again without passive is one that is not from then on. */
  subscribe(c: Subscriber, passive = false): void {
    if (this.subs.has(c) && (passive || !this.passive.has(c))) return;
    const first = !passive && this.active() === 0;
    if (this.subs.has(c)) this.passive.delete(c);
    else {
      this.subs.add(c);
      if (passive) this.passive.add(c);
    }
    clearTimeout(this.idle);
    this.idle = undefined;
    if (first && this.run && this.state !== 'ready') {
      // Without a connection while only the hub or passive subscribers
      // followed (no core ran, none was started for them): the
      // subscriber's try starts one, now, which the others hear of too.
      const told = this.state !== 'starting' || this.code !== '' || this.detail !== '';
      this.state = 'starting';
      this.code = '';
      this.detail = '';
      this.wakeup.wake();
      if (told) for (const o of this.subs) if (o !== c) o.send(JSON.stringify(this.stateMsg()));
    } else if (passive && this.run && this.state !== 'ready') this.wakeup.wake();
    c.send(JSON.stringify(this.stateMsg()));
    if (this.state === 'ready' || this.coreless()) c.send(JSON.stringify(this.snapshotMsg()));
    if (!this.run) this.start(!passive);
    else if (first) {
      this.publish();
      if (this.state === 'ready' && !this.ensured) this.ensureNow();
    }
  }

  /** Makes c, a subscriber, passive (its client may no longer start a
   * terminal core: it observes now); nothing is sent, as its state and
   * terminals stay what it has. */
  demote(c: Subscriber): void {
    if (this.subs.has(c)) this.passive.add(c);
  }

  /** Tells c, a subscriber, the backend's state and, when it is ready, its
   * terminals again: its client's streams of the machine ended without the
   * backend's doing (what the client may do there changed), and it attaches
   * anew, as after the machine came back. */
  resend(c: Subscriber): void {
    if (!this.subs.has(c)) return;
    c.send(JSON.stringify(this.stateMsg()));
    if (this.state === 'ready' || this.coreless()) c.send(JSON.stringify(this.snapshotMsg()));
  }

  /** Removes c; a backend without subscribers that the hub does not hold
   * closes its connection after idleMs. */
  unsubscribe(c: Subscriber): void {
    if (!this.subs.delete(c)) return;
    const passive = this.passive.delete(c);
    if (!passive && this.active() === 0) this.publish();
    if (this.subs.size === 0) this.idleLater();
  }

  /** Holds the backend for the hub (on), which observes the machine's
   * agents for its remote devices, or lets it go: held, it keeps its
   * connection, and the detection of the agents, without subscribers, and
   * starts no terminal core; let go without subscribers, it closes its
   * connection after idleMs. */
  setHeld(on: boolean): void {
    if (this.gone || this.held === on) return;
    this.held = on;
    if (!on) return this.idleLater();
    clearTimeout(this.idle);
    this.idle = undefined;
    if (!this.run) this.start(false);
  }

  /** Whether the hub holds the backend. */
  isHeld(): boolean {
    return this.held;
  }

  /** Closes the connection idleMs from now unless a subscriber or the hub
   * follows the machine by then. */
  private idleLater(): void {
    if (this.subs.size > 0 || this.held || !this.run || this.idle) return;
    this.idle = setTimeout(() => {
      this.idle = undefined;
      if (this.subs.size > 0 || this.held || !this.run) return;
      this.run.abort();
      this.run = null;
      this.publish();
    }, this.d.timing.idleMs);
  }

  /** Brings up the terminal core of a connection made while the backend
   * was only held, as for a subscriber (a core of another build is
   * restarted onto this build's, keeping its programs). */
  private ensureNow(): void {
    this.ensured = true;
    const run = this.run;
    if (!run) return;
    void this.ensure(false, AbortSignal.any([run.signal, this.d.signal])).then((res) => {
      if (res.code) this.d.logger(`term ${this.id}: ${res.code}${res.detail ? `: ${res.detail}` : ''}`);
    });
  }

  /** Ends the wait before the next try (the machine connected, or its core
   * was started from the UI). */
  wakeUp(): void {
    this.wakeup.wake();
  }

  /** Clears a prior UI stop when a disabled machine is enabled again, and
   * wakes the loop so the terminal core starts once the machine connects. */
  resetStopped(): void {
    this.stopped = false;
    this.wakeup.wake();
  }

  /** Drops the backend of a removed machine: its connection closes and its
   * clients no longer count it as subscribed. */
  close(): void {
    this.gone = true;
    clearTimeout(this.idle);
    this.idle = undefined;
    this.run?.abort();
    this.run = null;
    const subs = [...this.subs];
    this.subs.clear();
    this.passive.clear();
    for (const c of subs) c.dropped(this.id, this);
  }

  /** Brings the machine's terminal core up from the UI (lifecycle.ensure);
   * `{ code: '' }` or the error code + optional redacted detail of why not. */
  ensure(restart: boolean, signal: AbortSignal): Promise<EnsureResult> {
    return this.coreAction(async () => {
      const m = this.d.machines.get(this.id);
      if (!m || signal.aborted) return { code: Code.Offline };
      return ensure(
        m,
        { restart, stopped: () => this.stopped, id: this.id, core: this.d.coreChoice?.(m), signal, timeoutMs: this.d.timing.ensureMs },
        this.d,
      );
    });
  }

  async stopCore(signal: AbortSignal): Promise<void> {
    await this.coreAction(async () => {
      signal.throwIfAborted();
      const m = this.d.machines.get(this.id);
      if (!m) throw new Error('the machine is offline');
      await hcAction(m, 'stop', '', signal, this.d.timing.actionMs);
    });
  }

  private coreAction<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.coreOps.then(fn);
    this.coreOps = result.catch(() => {});
    return result;
  }

  /** Shows the backend's state in its machine's state: while a client that
   * is not passive follows the machine, or the backend is ready; one that
   * only the hub or passive clients follow shows nothing of why it is not. */
  private publish(): void {
    if (this.gone) return;
    const st: HCState | undefined =
      this.run && (this.active() > 0 || this.state === 'ready')
        ? {
            state: this.state,
            ...(this.code
              ? {
                  code: this.code,
                  error: { code: this.code, ...(this.detail ? { detail: this.detail } : {}) },
                }
              : {}),
            ...(this.version ? { version: this.version } : {}),
            ...(this.kind ? { kind: this.kind } : {}),
          }
        : undefined;
    const m = this.d.machines.get(this.id);
    if (!m) return;
    m.setHC(st);
    this.d.onReady?.(m, st?.state === 'ready');
  }

  private setState(state: BackendState, code: string, detail = ''): void {
    if (state !== 'ready') this.disconnected();
    if (this.state === state && this.code === code && this.detail === detail) return;
    this.state = state;
    this.code = code;
    this.detail = detail;
    this.broadcast(this.stateMsg());
    this.publish();
  }

  /** Forgets what was of the connection; the streams kept for terminals'
   * sizes went with it. */
  private disconnected(): void {
    const had = this.conn !== null;
    this.conn = null;
    // What was read of the core's documents is no longer followed.
    if (had) this.d.onDoc?.(this.id);
    this.terms = new Map();
    this.hidden = new Set();
    for (const st of this.parked.values()) st.close();
    this.parked.clear();
    this.typing.clear();
  }

  /** Starts the connection loop; a subscriber's start clears a stop from
   * the UI (the hub's own and a passive subscriber's do not: they start no
   * core). */
  private start(bySubscriber: boolean): void {
    const ac = new AbortController();
    this.run = ac;
    if (bySubscriber) this.stopped = false;
    void this.loop(ac, AbortSignal.any([ac.signal, this.d.signal]));
  }

  private async loop(ac: AbortController, signal: AbortSignal): Promise<void> {
    const t = this.d.timing;
    let backoff = t.backoffMinMs;
    while (!signal.aborted) {
      const m = this.d.machines.get(this.id);
      if (m && !m.spec().enabled) {
        this.setState('error', Code.Offline);
        await this.wakeup.until(Infinity, signal);
        backoff = t.backoffMinMs;
        continue;
      }
      const started = Date.now();
      const res = await this.serve(signal).catch((e: Error): EnsureResult => {
        this.d.logger(`term ${this.id}: ${e.message}`);
        const detail = defaultRedactor.redactLine(e.message);
        return { code: Code.Lost, ...(detail ? { detail } : {}) };
      });
      if (signal.aborted) break;
      const cur = this.d.machines.get(this.id);
      if (cur && !cur.spec().enabled) {
        this.setState('error', Code.Offline);
        await this.wakeup.until(Infinity, signal);
        backoff = t.backoffMinMs;
        continue;
      }
      if (res.code === NO_CORE) {
        backoff = t.backoffMinMs;
        // A client that is not passive subscribed meanwhile: its try
        // starts one, now.
        if (this.active() > 0) continue;
        // Followed only by the hub or passive subscribers, without a core:
        // none is started for them; the passive ones are told so, with no
        // terminals. Asked again when a client subscribes, the machine
        // connects or a core is started from the UI, else coreWaitMs later.
        const told = this.coreless();
        this.setState('error', NO_CORE);
        if (!told) this.broadcast(this.snapshotMsg());
        await this.wakeup.until(t.coreWaitMs, signal);
        continue;
      }
      this.setState('error', res.code, res.detail ?? '');
      if (Date.now() - started > t.stableMs) backoff = t.backoffMinMs;
      const why = await this.wakeup.until(retryDelay(backoff), signal);
      if (why === 'woken') backoff = t.backoffMinMs;
      else if (why === 'timeout') backoff = Math.min(backoff * 2, t.backoffMaxMs);
    }
    // A run that another took the place of leaves the state to it.
    if (this.run !== ac && this.run !== null) return;
    this.run = null;
    // Nothing observes the machine's agents any more: what is known of
    // them waits for the next connection.
    this.agents.suspend(false);
    this.disconnected();
    this.state = 'starting';
    this.code = '';
    this.detail = '';
    this.publish();
  }

  /** Connects to the machine's terminal core and passes its events on
   * until the connection ends; returns the code and optional detail of why. */
  private async serve(signal: AbortSignal): Promise<EnsureResult> {
    const t = this.d.timing;
    const m = this.d.machines.get(this.id);
    if (!m) return { code: Code.Offline };
    // The hub and passive subscribers alone connect only to a core that
    // runs; asking whether one does tells the passive ones nothing new.
    const forClients = this.active() > 0;
    if (forClients || !this.coreless()) this.setState('starting', '');
    const res = forClients ? await this.ensure(false, signal) : await this.coreRuns(m, signal);
    if (res.code || signal.aborted) return res;
    if (!forClients) this.setState('starting', '');
    this.ensured = forClients;
    const dial = AbortSignal.any([signal, AbortSignal.timeout(t.dialMs)]);
    let rw: Duplex;
    try {
      const { conn } = await m.open({ op: Op.HCAPI }, { signal: dial, timeoutMs: t.dialMs });
      const rest = conn.reader.release();
      rw = rest === conn.stream ? conn.stream : pairDuplex(rest, conn.stream);
    } catch (e) {
      const detail = defaultRedactor.redactLine((e as Error)?.message ?? '');
      return { code: Code.Connect, ...(detail ? { detail } : {}) };
    }
    let conn: Conn;
    let hello: Hello;
    try {
      ({ conn, hello } = await Conn.dial(rw, dial));
    } catch (e) {
      this.d.logger(`term ${this.id}: ${(e as Error).message}`);
      const detail = defaultRedactor.redactLine((e as Error).message);
      return { code: Code.Connect, ...(detail ? { detail } : {}) };
    }
    const detect = new AbortController();
    const quiet = new AbortController();
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      let events: Events;
      let subscribed: Subscribed;
      try {
        ({ events, subscribed } = await conn.subscribe({}, { signal: dial }));
      } catch (e) {
        const detail = defaultRedactor.redactLine((e as Error)?.message ?? '');
        return { code: Code.Connect, ...(detail ? { detail } : {}) };
      }
      if (signal.aborted) return { code: '' };
      this.conn = conn;
      this.version = hello.version ?? '';
      this.kind = coreKindOf(hello);
      this.core = hello.core ?? { id: '', name: '' };
      ({ terms: this.terms, hidden: this.hidden } = indexTerminals(subscribed.terminals ?? []));
      // The agents known before stand in the records until the detection
      // reports them again (or not: they are gone then).
      for (const addr of this.hidden) this.agents.forget(addr);
      for (const addr of this.terms.keys()) this.agents.merge(addr);
      this.state = 'ready';
      this.code = '';
      this.detail = '';
      if (this.subs.size) {
        const state = JSON.stringify(this.stateMsg());
        const snap = JSON.stringify(this.snapshotMsg());
        for (const c of this.subs) {
          c.send(state);
          c.send(snap);
        }
      }
      this.publish();
      // A client that subscribed while only the hub or passive clients
      // followed.
      if (this.active() > 0 && !this.ensured) this.ensureNow();
      // The core's documents are followed from now on.
      this.d.onDoc?.(this.id);
      // Which coding agents run in the terminals, while this connection
      // lasts.
      const gen = ++this.generation;
      void followAgents(m, this.agents, {
        sessions: this.d.sessions,
        onSessionsChange: this.d.onSessionsChange,
        signal: AbortSignal.any([signal, detect.signal]),
        current: () => this.generation === gen && !this.gone,
        timing: t,
      });
      const recv = AbortSignal.any([signal, quiet.signal]);
      watchdog = setTimeout(() => quiet.abort(), t.silenceMs);
      for (;;) {
        let n: Notification;
        try {
          n = await events.recv(recv);
        } catch {
          return { code: Code.Lost };
        }
        // What was queued before the run ended is not the next run's.
        if (signal.aborted) return { code: '' };
        watchdog.refresh();
        try {
          this.event(n);
        } catch (e) {
          this.d.logger(`term ${this.id}: event ${n.type || n.method}: ${(e as Error).message}`);
        }
      }
    } finally {
      clearTimeout(watchdog);
      detect.abort();
      conn.close();
      // A connection lost while the machine is followed: its agents stand
      // until the next one confirms them, or for agentsStaleMs. Its end on
      // purpose is the loop's to tell.
      if (!signal.aborted) this.agents.suspend(true);
    }
  }

  /** `{ code: '' }` when the machine runs a terminal core, `{ code: NO_CORE }`
   * when it runs none, else why it cannot tell: the hub alone starts none. */
  private async coreRuns(m: Machine, signal: AbortSignal): Promise<EnsureResult> {
    if (!online(m) || !m.state().info) return { code: Code.Offline };
    const t = this.d.timing;
    try {
      const st = await hcStatus(m, AbortSignal.any([signal, AbortSignal.timeout(t.statusMs)]), t.statusMs, this.d.coreChoice?.(m));
      return { code: st.running ? '' : NO_CORE };
    } catch {
      return { code: Code.Offline };
    }
  }

  // Terminal records and events

  /** Applies a notification to the terminals, as herdr-core's API
   * describes each type, and passes it on to the subscribers. */
  private event(n: Notification): void {
    if (n.method === 'missed') {
      // The snapshot is the whole state.
      ({ terms: this.terms, hidden: this.hidden } = indexTerminals(n.terminals ?? []));
      for (const addr of this.terms.keys()) this.agents.merge(addr);
      // What runs in a terminal hidden meanwhile is no longer the clients'
      // to know, and their streams of it end.
      for (const addr of this.hidden) {
        this.agents.forget(addr);
        this.closeStreams(addr);
      }
      // The events missed may have ended terminals: a parked stream of one
      // gone or over ends too.
      for (const addr of [...this.parked.keys()]) if (this.terms.get(addr)?.state !== 'live') this.unpark(addr);
      this.broadcast(this.snapshotMsg());
      // So may have documents.
      this.d.onDoc?.(this.id);
      return;
    }
    if (n.method !== 'event') return;
    // Another machine's terminals and documents are none of the clients'.
    if (otherMachine(n.terminal) || n.machine) return;
    const data = isObject(n.data) ? n.data : null;
    let outData: unknown = n.data;
    const addr = n.terminal;
    if (n.type === 'doc' && !addr) this.d.onDoc?.(this.id, typeof data?.name === 'string' && data.name ? data.name : undefined);
    if (addr) {
      if (this.conceal(n, data)) return;
      const t = this.terms.get(addr);
      switch (n.type) {
        case 'created':
        case 'restarted': {
          // A copy: what is merged into the record is not in the event.
          const cleaned = data ? cleanRecord(structuredClone(data)) : {};
          this.terms.set(addr, structuredClone(cleaned));
          this.agents.merge(addr);
          if (data) outData = cleaned;
          break;
        }
        case 'removed':
          this.terms.delete(addr);
          this.unpark(addr);
          break;
        case 'labels':
          if (isObject(data?.record)) {
            const cleaned = cleanRecord(structuredClone(data.record));
            this.terms.set(addr, structuredClone(cleaned));
            this.agents.merge(addr);
            outData = { ...data, record: cleaned };
          } else if (t) t.labels = data?.labels ?? null;
          break;
        case 'turn':
          if (!t) break;
          t.turn = data?.turn ?? null;
          this.agents.keepSeen(addr);
          break;
        default: // lost, keep, finished, status, title, size, foreground
          if (!t) break;
          if (n.type === 'foreground') {
            if (n.data === undefined || n.data === null) delete t.foreground;
            else {
              const fg = cleanForeground(data);
              if (fg === null) {
                delete t.foreground;
                outData = null;
              } else if (fg !== undefined) {
                t.foreground = fg;
                outData = fg;
              } else t.foreground = data;
            }
            break;
          }
          if (data) Object.assign(t, data);
          if (n.type === 'finished') {
            t.state = 'finished';
            delete t.foreground;
            this.unpark(addr);
          } else if (n.type === 'lost') {
            delete t.pid;
            delete t.foreground;
          } else if (n.type === 'status') {
            // A done seen before its report reached the core.
            this.agents.keepSeen(addr);
          }
      }
    }
    const msg: Record<string, unknown> = { t: 'event', m: this.id, type: n.type };
    if (addr) msg.terminal = addr;
    if (outData !== undefined) msg.data = outData;
    this.broadcast(msg);
    // A record replaced by the event lacks the agent the core knows of:
    // clients get it again right behind.
    if (addr && (n.type === 'created' || n.type === 'restarted' || n.type === 'labels')) {
      const again = this.agents.again(addr);
      if (again) this.broadcast(again);
    }
  }

  /** Whether an event is about a hidden terminal, which is then none of the
   * clients'; keeps the hidden set: a terminal that is created hidden, or
   * becomes so (gets the label), is hidden, and the clients that knew it
   * are told that it was removed and lose their streams of it; one that is
   * hidden stays so until it is removed, whatever becomes of its labels. */
  private conceal(n: Notification, data: Rec | null): boolean {
    const addr = n.terminal;
    if (this.hidden.has(addr)) {
      if (n.type === 'removed') this.hidden.delete(addr);
      return true;
    }
    let rec: unknown = data; // created, restarted: the terminal's record
    switch (n.type) {
      case 'created':
      case 'restarted':
        break;
      case 'labels':
        // All its labels now; its name is in the record the clients have.
        rec = isObject(data?.record) ? data.record : { labels: data?.labels, name: this.terms.get(addr)?.name };
        break;
      default:
        return false;
    }
    if (!hiddenRecord(rec)) return false;
    this.hidden.add(addr);
    this.agents.forget(addr);
    if (this.terms.delete(addr)) this.broadcast({ t: 'event', m: this.id, type: 'removed', terminal: addr, data: {} });
    // Streams attached before it was hidden, while it was not yet known as
    // hidden, or in the instant before.
    this.closeStreams(addr);
    return true;
  }

  /** Marks a terminal's ended turn seen (a client focused it). */
  seen(addr: string): void {
    this.agents.seen(addr);
  }

  // What clients name

  /** target, a terminal as a client names it, as the core names one of the
   * clients' terminals, known without asking the core: null for another
   * machine's or a hidden one (by its address or the chat host's name). */
  localTarget(target: string): string | null {
    const local = localName(target, this.core);
    if (local === null || this.hidden.has(local) || isChatHostName(local)) return null;
    return local;
  }

  /** The address of the terminal target names, as the terminal core reads
   * it. A terminal the clients know is named by its address (also after
   * the core's own id or name); any other target (a name, or the address
   * of a terminal whose creation has not reached the backend yet, or that
   * is hidden and whose event has not) is looked up with terminal.get
   * first, and the call that follows names the terminal found by its
   * address: what a name names can change, an address cannot. Throws
   * NotClients for a terminal that is none of the clients', without asking
   * the core when the backend knows; the core's error when the lookup
   * fails. */
  async resolve(target: string, conn: Conn, signal: AbortSignal): Promise<string> {
    const local = localName(target, this.core);
    if (local === null) throw new NotClients('machine');
    if (this.hidden.has(local) || isChatHostName(local)) throw new NotClients('hidden');
    if (this.terms.has(local)) return local;
    const rec = await conn.call<unknown>('terminal.get', { terminal: local }, { signal });
    const addr = isObject(rec) && typeof rec.address === 'string' ? rec.address : '';
    if (!addr) throw new Error('hc: terminal.get: a record without an address');
    if (otherMachine(addr)) throw new NotClients('machine');
    if (hiddenRecord(rec) || this.hidden.has(addr)) throw new NotClients('hidden');
    return addr;
  }

  /** The result of terminal.list with only the clients' terminals;
   * undefined for a result that is no list of terminals. */
  visible(result: unknown): unknown {
    return visibleList(result, (addr) => this.hidden.has(addr));
  }

  /** The addresses of the clients' live terminals, sorted. */
  live(): string[] {
    return [...this.terms.entries()]
      .filter(([, rec]) => rec.state === 'live')
      .map(([addr]) => addr)
      .sort();
  }

  // Streams

  /** Counts a client's stream that sets terminal's size, attached through
   * conn; the stream parked for the terminal ends now that it has another
   * viewer. */
  joined(conn: Conn, terminal: string): void {
    if (this.conn !== conn) return;
    this.typing.set(terminal, (this.typing.get(terminal) ?? 0) + 1);
    const old = this.parked.get(terminal);
    this.parked.delete(terminal);
    old?.close();
  }

  /** Takes a stream that set terminal's size from the client that had it.
   * With park (the client let go of it, the terminal lives on) the last one
   * of a terminal stays attached, so that the terminal keeps its size; any
   * other is closed. */
  left(conn: Conn, terminal: string, st: Stream, park: boolean): void {
    let keep = false;
    if (this.conn === conn) {
      const n = this.typing.get(terminal) ?? 0;
      if (n > 1) this.typing.set(terminal, n - 1);
      else {
        this.typing.delete(terminal);
        keep = park && this.terms.get(terminal)?.state === 'live';
      }
    }
    if (!keep) {
      st.close();
      return;
    }
    const old = this.parked.get(terminal);
    st.discardOutput();
    this.parked.set(terminal, st);
    old?.close();
  }

  /** Ends the stream parked for a terminal that is over. */
  private unpark(terminal: string): void {
    const st = this.parked.get(terminal);
    if (!st) return;
    this.parked.delete(terminal);
    st.close();
  }

  /** Ends the clients' streams of terminal addr, which became hidden, also
   * those of clients that no longer follow the machine: their pumps tell
   * the clients that they closed. */
  private closeStreams(addr: string): void {
    this.unpark(addr);
    for (const ts of this.tracked) if (ts.terminal === addr) ts.stream.close();
  }

  /** Has the backend know a client's stream until untrack; whether its
   * terminal is hidden by now (the stream is to end). */
  track(ts: ClientStream): boolean {
    this.tracked.add(ts);
    return this.hidden.has(ts.terminal);
  }

  /** Forgets a stream that ended or that its client let go of. */
  untrack(ts: ClientStream): void {
    this.tracked.delete(ts);
  }
}
