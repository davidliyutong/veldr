// The hub's machines: their order, the changes the UI makes (add, remove,
// rename, enable, reorder), stored in the machines file, and the states and
// agent events the pages follow.
import type { Logger } from '#shared/lib/log.ts';
import { raceTimeout } from '#shared/lib/process-lifecycle.ts';
import { Pending } from '#shared/lib/wait.ts';
import { Forgetting, type MachineStorage } from './forgetting.ts';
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
  storage?: MachineStorage;
  dial: Dialer;
  logger: Logger;
  localSupported?: boolean;
  timing?: Partial<Timing>;
  /** Bounds how long deletion and reuse wait on a shared cleanup. */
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
  restored?(): void;
  forget?(id: string): void | Promise<void>;
  /** A tombstone was cleared. Observers may now reread persisted data. */
  forgotten?(id: string): void;
  agent?(ev: AgentEvent): void;
}

export class Machines {
  private order: string[] = [];
  private readonly cleanup: Forgetting;
  private readonly held = new Map<string, Spec>();
  private readonly writers = new WeakMap<Machine, { stop: AbortController; pending: Pending }>();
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
    this.cleanup = new Forgetting(
      o,
      (id) => this.forget(id),
      (id) => {
        this.restore(id);
        for (const l of this.listeners) l.forgotten?.(id);
      },
    );
    for (const s of o.specs) {
      if (o.registry.pendingCleanup(s.id)) {
        this.held.set(s.id, s);
        continue;
      }
      this.order.push(s.id);
      this.byId.set(s.id, this.create(s));
    }
    this.order = sortByOrder(this.order, o.registry.getOrder());
  }

  private restore(id: string) {
    const spec = this.held.get(id);
    if (!spec || this.signal?.aborted) return;
    this.held.delete(id);
    const m = this.create(spec);
    this.byId.set(id, m);
    this.order = sortByOrder([...this.order, id], this.o.registry.getOrder());
    this.start(m);
    for (const l of this.listeners) l.restored?.();
  }

  /** The caller owns the full write, including any asynchronous worker.
   * Retiring the identity cancels it and waits for its actual completion. */
  write<T>(machine: Machine, task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.get(machine.id) !== machine) throw unknownMachine();
    let writers = this.writers.get(machine);
    if (!writers) {
      writers = { stop: new AbortController(), pending: new Pending() };
      this.writers.set(machine, writers);
    }
    const work = Promise.withResolvers<T>();
    writers.pending.track(work.promise);
    try {
      work.resolve(task(writers.stop.signal));
    } catch (error) {
      work.reject(error);
    }
    return work.promise;
  }

  async forget(id: string) {
    const results = await Promise.allSettled([...this.listeners].map(async (l) => l.forget?.(id)));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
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
    if (!signal.aborted) this.cleanup.replay();
    for (const id of this.order) this.start(this.byId.get(id)!);
    await new Promise<void>((r) => (signal.aborted ? r() : signal.addEventListener('abort', () => r(), { once: true })));
    await Promise.all([this.cleanup.close(), ...this.running]);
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
    this.stops.set(m.id, () => {
      ac.abort();
      return tracked;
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
    const other = (s: Spec) => s.id !== id && match(s);
    return this.list().some((m) => other(m.spec())) || this.o.registry.specs().some(other) || [...this.held.values()].some(other);
  }

  /** Stores s when the registry keeps it: a machine added from the UI, and
   * the local machine. */
  private store(s: Spec): void {
    if (this.o.registry.get(s.id) || s.id === LOCAL_ID) this.o.registry.put(s);
  }

  // Timing out a caller never detaches the old worker. The tombstone is
  // authoritative even if another attempt changed the catalog meanwhile.
  private async waitForCleanup(id: string, drain?: Promise<void>) {
    const job = this.cleanup.run(id, drain);
    const finished = await raceTimeout(job, this.o.removeWaitMs ?? 15_000, { unref: true });
    return finished && !this.o.registry.pendingCleanup(id);
  }

  /** Adds an ssh machine and starts connecting to it. */
  async add(s: { id: string; label: string; target: string }): Promise<Machine> {
    if (this.o.registry.pendingCleanup(s.id) && !(await this.waitForCleanup(s.id))) throw new Fail('machine_cleanup_pending', 409);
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
    if (this.o.registry.pendingCleanup(next.id)) {
      void this.cleanup.run(next.id);
      throw new Fail('machine_cleanup_pending', 409);
    }
    if (!next.id || next.id === id || this.taken(id, (o) => o.id === next.id || (o.kind === 'ssh' && o.target === next.target)))
      throw new Fail('machine_exists', 409, 'machine exists');
    const label = old.label === old.target ? next.target : old.label;
    const spec: Spec = { id: next.id, label, kind: 'ssh', target: next.target, enabled: true };
    // Persist the replacement before dropping the old machine so a failed save
    // leaves the existing machine intact.
    this.cleanup.check();
    this.o.registry.replace(id, spec);
    // Publish the same order as the registry before abort callbacks or
    // concurrent list edits can observe a missing slot.
    const m = this.create(spec);
    this.order[this.order.indexOf(id)] = spec.id;
    this.byId.delete(id);
    this.byId.set(spec.id, m);
    const stopped = this.retire(old);
    this.start(m);
    return { machine: m, replaced: true, stopped };
  }

  /** Removes an ssh machine and ends its session. */
  async remove(id: string): Promise<void> {
    const m = this.must(id);
    if (m.local) throw new Fail('local', 400, 'the local machine cannot be removed');
    this.cleanup.check();
    this.o.registry.delete(id);
    this.byId.delete(id);
    this.order = this.order.filter((x) => x !== id);
    await this.retire(m);
  }

  private async retire(m: Machine) {
    const writers = this.writers.get(m);
    const stop = this.stops.get(m.id);
    this.stops.delete(m.id);
    const drain = Promise.withResolvers<void>();
    const cleared = this.waitForCleanup(m.id, drain.promise);
    writers?.stop.abort();
    drain.resolve(Promise.all([stop?.(), writers?.pending.idle()]).then(() => {}));
    if (!(await cleared)) this.o.logger(`machine ${m.label}: cleanup still pending`);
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
