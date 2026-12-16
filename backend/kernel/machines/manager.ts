// The hub's machines: their order, the changes the UI makes (add, remove,
// rename, enable, reorder), stored in the machines file, and the states and
// agent events the pages follow.
import type { Logger } from '#shared/lib/log.ts';
import type { DiagnosticHub } from '../diagnostics/ring.ts';
import { Fail, unknownMachine } from '../fail.ts';
import { Machine, type Dialer, type StreamHandler, type Timing } from './machine.ts';
import type { Registry } from './registry.ts';
import { LOCAL_ID, sortByOrder, validTarget, type Spec, type State } from './spec.ts';
import type { Session } from './transport/session.ts';

/** An event an agent reports for its machine (agent detection), passed on
 * to the pages. */
export interface AgentEvent {
  m: string;
  data: unknown;
}

export interface MachinesOptions {
  specs: readonly Spec[];
  registry: Registry;
  dial: Dialer;
  logger: Logger;
  localSupported?: boolean;
  timing?: Partial<Timing>;
  /** How long removing a machine waits for its session to end. */
  removeWaitMs?: number;
  /** Optional asynchronous transport upgrade hook (e.g. SSH+Yamux -> QUIC),
   * invoked when an SSH machine transitions to ready with transport 'yamux'.
   * Returning a Session triggers a hitless Machine.upgradeSession(next). */
  upgradeTransport?: (spec: Spec, session: Session, sshConn: string, signal: AbortSignal) => Promise<Session | null>;
  /** Optional shared bounded diagnostic ring buffer. */
  diagnostics?: DiagnosticHub;
}

export interface MachinesListener {
  state?(st: State): void;
  agent?(ev: AgentEvent): void;
}

export class Machines {
  private order: string[] = [];
  private readonly byId = new Map<string, Machine>();
  private readonly stops = new Map<string, () => Promise<void>>();
  private readonly listeners = new Set<MachinesListener>();
  private readonly o: MachinesOptions;
  private streams: StreamHandler | undefined;
  private signal: AbortSignal | null = null;
  private readonly running = new Set<Promise<void>>();
  private readonly machineSignals = new Map<string, AbortSignal>();
  private readonly upgradeAttempted = new WeakSet<Session>();
  /** Signs an ssh machine in with a secret its user saved, once: what the
   * dial of the host asks when ssh could not authenticate without the user
   * (the machines feature sets it; features/machines/sshlogin.ts). Whether
   * ssh authenticated, so that the dial is worth another try. */
  storedLogin: ((spec: Spec, signal: AbortSignal) => Promise<boolean>) | undefined;

  constructor(o: MachinesOptions) {
    this.o = o;
    for (const s of o.specs) {
      this.order.push(s.id);
      this.byId.set(s.id, this.create(s));
    }
    this.order = sortByOrder(this.order, o.registry.getOrder());
  }

  private create(s: Spec): Machine {
    const m: Machine = new Machine(s, {
      dial: this.o.dial,
      logger: this.o.logger,
      diagnostics: this.o.diagnostics,
      localSupported: this.o.localSupported ?? process.platform !== 'win32',
      timing: this.o.timing,
      streams: () => this.streams,
      publish: (st) => {
        if (this.byId.get(st.id) === m) {
          for (const l of this.listeners) l.state?.(st);
          if (this.o.upgradeTransport && st.kind === 'ssh' && st.status === 'ready' && st.transport === 'yamux') {
            this.maybeUpgradeTransport(m);
          }
        }
      },
    });
    return m;
  }

  /** Serves the streams agents open towards the hub. */
  setStreamHandler(h: StreamHandler): void {
    this.streams = h;
  }

  /** Keeps every machine connected until signal ends; resolves once their
   * sessions ended. */
  async run(signal: AbortSignal): Promise<void> {
    this.signal = signal;
    for (const id of this.order) this.start(this.byId.get(id)!);
    await new Promise<void>((r) => (signal.aborted ? r() : signal.addEventListener('abort', () => r(), { once: true })));
    await Promise.all(this.running);
  }

  private start(m: Machine): void {
    if (!this.signal || this.signal.aborted) return;
    const ac = new AbortController();
    const parent = this.signal;
    const stop = () => ac.abort();
    parent.addEventListener('abort', stop, { once: true });
    this.machineSignals.set(m.id, ac.signal);
    const done = m.run(ac.signal).catch((e) => this.o.logger(`machine ${m.label}: ${(e as Error).message}`));
    const tracked = done.finally(() => {
      parent.removeEventListener('abort', stop);
      if (this.machineSignals.get(m.id) === ac.signal) this.machineSignals.delete(m.id);
      this.running.delete(tracked);
    });
    this.running.add(tracked);
    const wait = this.o.removeWaitMs ?? 15_000;
    this.stops.set(m.id, async () => {
      ac.abort();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = await Promise.race([tracked.then(() => false), new Promise<boolean>((r) => (timer = setTimeout(() => r(true), wait)))]);
      clearTimeout(timer);
      if (late) this.o.logger(`machine ${m.label}: session did not end within ${wait / 1000}s`);
    });
  }

  private maybeUpgradeTransport(m: Machine): void {
    const hook = this.o.upgradeTransport;
    if (!hook || !m.connected) return;
    const sess = m.live();
    if (sess.closed || sess.transport !== 'yamux' || this.upgradeAttempted.has(sess)) return;
    this.upgradeAttempted.add(sess);

    const spec = m.spec();
    const sshConn = m.sshConnection;
    const machineSignal = this.machineSignals.get(m.id);
    if (machineSignal?.aborted || this.signal?.aborted) return;

    const ac = new AbortController();
    const onAbort = () => ac.abort();
    machineSignal?.addEventListener('abort', onAbort, { once: true });
    this.signal?.addEventListener('abort', onAbort, { once: true });
    void sess.done().then(onAbort);

    void (async () => {
      try {
        // Yield past Machine.hello() -> Machine.serve() handoff setup so
        // upgradeSession() is active even if hook resolves synchronously.
        await Promise.resolve();
        await Promise.resolve();
        if (ac.signal.aborted || this.byId.get(m.id) !== m || !m.connected || m.live() !== sess) return;
        const next = await hook(spec, sess, sshConn, ac.signal);
        if (!next) return;
        if (ac.signal.aborted || this.byId.get(m.id) !== m || !m.connected || m.live() !== sess) {
          next.close();
          return;
        }
        if (!m.upgradeSession(next)) next.close();
      } catch (e) {
        if (!ac.signal.aborted) this.o.logger(`machine ${m.label}: transport upgrade skipped: ${(e as Error).message}`);
      } finally {
        machineSignal?.removeEventListener('abort', onAbort);
        this.signal?.removeEventListener('abort', onAbort);
      }
    })();
  }

  get(id: string): Machine | undefined {
    return this.byId.get(id);
  }

  /** The machine of id; fails unknown_machine. */
  must(id: string): Machine {
    const m = this.byId.get(id);
    if (!m) throw unknownMachine();
    return m;
  }

  list(): Machine[] {
    return this.order.map((id) => this.byId.get(id)!);
  }

  states(): State[] {
    return this.list().map((m) => m.state());
  }

  /** Follows the machines' states and agent events until the returned
   * function is called. */
  subscribe(l: MachinesListener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  /** Passes an agent's event on to the listeners. */
  publishAgent(ev: AgentEvent): void {
    if (!this.byId.has(ev.m)) return;
    for (const l of this.listeners) l.agent?.(ev);
  }

  /** Another machine, or a stored record, matches. */
  private taken(id: string, match: (s: Spec) => boolean): boolean {
    return this.list().some((m) => m.id !== id && match(m.spec())) || this.o.registry.specs().some((s) => s.id !== id && match(s));
  }

  /** Stores s when the registry keeps it: a machine added from the UI, and
   * the local machine. */
  private store(s: Spec): void {
    if (this.o.registry.get(s.id) || s.id === LOCAL_ID) this.o.registry.put(s);
  }

  /** Adds an ssh machine and starts connecting to it. */
  add(s: { id: string; label: string; target: string }): Machine {
    if (!validTarget(s.target)) throw new Fail('invalid_target', 400, 'invalid ssh target');
    if (!s.id || this.taken('', (o) => o.id === s.id || (o.kind === 'ssh' && o.target === s.target)))
      throw new Fail('machine_exists', 409, 'machine exists');
    const spec: Spec = { id: s.id, label: s.label, kind: 'ssh', target: s.target, enabled: true };
    this.o.registry.put(spec);
    const m = this.create(spec);
    this.order.push(spec.id);
    this.byId.set(spec.id, m);
    this.start(m);
    return m;
  }

  /** Replaces an SSH machine's target by removing it and adding a fresh
   * machine with a new id at the same position in the order (keeping a custom
   * label). When the target is unchanged, returns the existing machine
   * without replacing it. */
  replaceTarget(
    id: string,
    next: { id: string; target: string },
  ): { machine: Machine; replaced: false } | { machine: Machine; replaced: true; stopped: Promise<void> } {
    const old = this.must(id);
    if (old.local) throw new Fail('local', 400, 'the local machine cannot be changed');
    if (!validTarget(next.target)) throw new Fail('invalid_target', 400, 'invalid ssh target');
    if (old.target === next.target) return { machine: old, replaced: false };
    if (!next.id || this.taken(id, (o) => o.id === next.id || (o.kind === 'ssh' && o.target === next.target)))
      throw new Fail('machine_exists', 409, 'machine exists');
    const label = old.label === old.target ? next.target : old.label;
    const spec: Spec = { id: next.id, label, kind: 'ssh', target: next.target, enabled: true };
    // Persist the replacement before dropping the old machine so a failed save
    // leaves the existing machine intact.
    this.o.registry.replace(id, spec);
    // Publish the same order as the registry before abort callbacks or
    // concurrent list edits can observe a missing slot.
    const m = this.create(spec);
    this.order[this.order.indexOf(id)] = spec.id;
    this.byId.delete(id);
    this.byId.set(spec.id, m);
    const stopped = this.stopSession(id);
    this.start(m);
    return { machine: m, replaced: true, stopped };
  }

  /** Removes an ssh machine and ends its session. */
  async remove(id: string): Promise<void> {
    const m = this.must(id);
    if (m.local) throw new Fail('local', 400, 'the local machine cannot be removed');
    this.o.registry.delete(id);
    this.byId.delete(id);
    this.order = this.order.filter((x) => x !== id);
    await this.stopSession(id);
  }

  private stopSession(id: string): Promise<void> {
    const stop = this.stops.get(id);
    this.stops.delete(id);
    return stop?.() ?? Promise.resolve();
  }

  setLabel(id: string, label: string): void {
    const m = this.must(id);
    if (this.taken(id, (s) => s.label === label)) throw new Fail('label_taken', 409, 'another machine has this label');
    this.store({ ...m.spec(), label });
    m.setLabel(label);
  }

  setEnabled(id: string, on: boolean): void {
    const m = this.must(id);
    const s = { ...m.spec(), enabled: on };
    // The local machine's record keeps only a label the user gave it.
    if (m.local) s.label = this.o.registry.get(id)?.label ?? '';
    this.store(s);
    m.setEnabled(on);
  }

  /** Reorders the machines: ids names each of them once. */
  setOrder(ids: readonly string[], before: readonly string[]): void {
    if (before.length !== this.order.length || before.some((id, i) => id !== this.order[i]))
      throw new Fail('conflict', 409, 'the machine order changed');
    if (ids.length !== this.order.length || new Set(ids).size !== ids.length || ids.some((id) => !this.byId.has(id)))
      throw new Fail('invalid', 400, 'the order does not name each machine once');
    this.o.registry.setOrder(ids);
    this.order = [...ids];
  }
}
