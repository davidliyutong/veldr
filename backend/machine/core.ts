// The instance's terminal core on this host (docs/features/21-terminal-core.md).
// Two serve the hc protocol on <run>/hc.sock: the built-in core (InternalCore:
// a standalone `termcore` daemon over one detached `veldr-holder` per terminal),
// the default, and herdr-core (HerdrCore), kept as a fallback until a future
// release removes it.
// Whichever answers on the socket is adopted, whatever the hub asks for:
// starting the other over it would leave its terminals unreachable. Which
// one runs is never stored; the socket and the veldr-holders tell. The
// programs belong to the user's account, not to the node: they keep running
// when the node exits, until the stop action, which only an instance's own
// command gives, or an explicit offline transition.
import { connect } from 'node:net';
import { join } from 'node:path';
import { LAYOUT_DOCUMENT } from '#shared/lib/layout.ts';
import { SLUG } from '#shared/lib/brand.ts';
import { Fail } from '#shared/lib/fail.ts';
import { discard, type Logger } from '#shared/lib/log.ts';
import * as hostid from '#shared/host/hostid.ts';
import { makeRun, type Dirs } from '#shared/host/hostdirs.ts';
import { HCCode, type CoreChoice, type CoreKind, type HCStatus } from '#shared/proto/agentproto/index.ts';
import { coreKindOf, probe, type Hello } from '#shared/proto/hc/index.ts';
import type { Carried } from './exefile.ts';
import { HerdrCore } from './herdrcore.ts';
import { inventoryOf } from './coreinventory.ts';
import {
  decideCoreStart,
  probeCoreTakeover,
  type CoreStartCapabilities,
  type CoreStartDecision,
  type CoreTakeoverState,
} from './coretakeover.ts';
import { dialHC } from './hidden.ts';
import { InternalCore } from './termcore/backend.ts';
import { TermcoreStore, termcoreDbPath } from './termcore/store.ts';

export { validDigest } from './exefile.ts';

/** The terminal core's session of instance on this host:
 * <slug>[-<instance>]-<hostid.id>. A core keeps its terminals and its state
 * per session name; the host's id keeps the cores of hosts that share the
 * home apart. */
export const hcSession = (instance: string): string => (instance === '' ? `${SLUG}-${hostid.id()}` : `${SLUG}-${instance}-${hostid.id()}`);

const kindOf = coreKindOf;

export interface TerminalCoreOptions {
  /** Gives the herdr-core this build carries (tests give another). */
  carryHC?: () => Carried | null;
  /** Gives the veldr-holder this build carries (tests give another). */
  carryPtyHolder?: () => Carried | null;
  /** Gives the termcore daemon this build carries (tests give another). */
  carryTermcore?: () => Carried | null;
  /** A veldr-holder to run instead of the installed one. */
  ptyHolderBin?: string;
  /** A termcore daemon to run instead of the installed one. */
  termcoreBin?: string;
  logger?: Logger;
  env?: NodeJS.ProcessEnv;
}

/** Where the core stands, or would after a start. */
export interface CoreChoiceResult {
  kind: CoreKind;
  /** A core of that kind answers on the socket. */
  running: boolean;
}

export class TerminalCore {
  readonly instance: string;
  readonly internal: InternalCore;
  readonly herdr: HerdrCore;
  private readonly dirs: Dirs;
  readonly logger: Logger;
  /** Installs, starts and stops run one at a time. */
  private op: Promise<unknown> = Promise.resolve();
  private phase: 'serving' | 'handed-over' = 'serving';
  constructor(instance: string, dirs: Dirs, o: TerminalCoreOptions = {}) {
    this.instance = instance;
    this.dirs = dirs;
    this.logger = o.logger ?? discard;
    this.herdr = new HerdrCore({ dirs, session: this.session, socket: this.socket, carry: o.carryHC });
    this.internal = new InternalCore({
      dirs,
      session: this.session,
      socket: this.socket,
      logger: this.logger,
      carry: o.carryPtyHolder,
      carryCore: o.carryTermcore,
      holderBin: o.ptyHolderBin,
      coreBin: o.termcoreBin,
      env: o.env,
    });
  }

  get session(): string {
    return hcSession(this.instance);
  }
  /** The API socket, in the private run directory. */
  get socket(): string {
    return join(this.dirs.run, 'hc.sock');
  }

  /** The hello of the core that answers on the socket within 5 s; null when
   * none does. */
  async hello(signal?: AbortSignal): Promise<Hello | null> {
    const c = connect(this.socket);
    c.on('error', () => {});
    try {
      const timeout = AbortSignal.timeout(5000);
      const sig = signal ? AbortSignal.any([signal, timeout]) : timeout;
      await new Promise<void>((res, rej) => {
        c.once('connect', res);
        c.once('error', rej);
        sig.addEventListener('abort', () => rej(new Error('timeout')), { once: true });
      });
      return await probe(c, sig);
    } catch {
      c.destroy();
      return null;
    }
  }

  /** The version of the core that answers, null when none does. */
  async probe(signal?: AbortSignal): Promise<string | null> {
    return (await this.hello(signal))?.version ?? null;
  }

  /** The kind of the core that answers on the socket, null when none does. */
  async running(signal?: AbortSignal): Promise<CoreKind | null> {
    const h = await this.hello(signal);
    return h ? kindOf(h) : null;
  }

  /** Authoritative read-only takeover state of hc.sock without modifying or
   * removing sockets. */
  async takeoverState(signal?: AbortSignal): Promise<CoreTakeoverState> {
    return probeCoreTakeover(this.socket, {
      signal,
      hostedHere: this.internal.running,
      hasHolders: () => this.internal.hasHolders(),
    });
  }

  /** Evaluates the takeover state and start/adopt/refuse decision under one
   * centralized rule (decideCoreStart). */
  async decide(pref: CoreChoice = 'auto', signal?: AbortSignal): Promise<{ state: CoreTakeoverState; decision: CoreStartDecision }> {
    const state = await this.takeoverState(signal);
    const capabilities: CoreStartCapabilities =
      state.phase === 'absent'
        ? {
            internalEmbedded: (await this.internal.embedded()) !== null && (await this.internal.embeddedCore()) !== null,
            internalAvailable: await this.internal.available(),
          }
        : { internalEmbedded: false, internalAvailable: false };
    return { state, decision: decideCoreStart(state, pref, capabilities) };
  }

  /** Fallback core kind when no core answers hello (does not authorize a start). */
  private async preferredKind(pref: CoreChoice): Promise<CoreKind> {
    const decision = decideCoreStart({ phase: 'absent', hasHolders: await this.internal.hasHolders() }, pref, {
      internalEmbedded: (await this.internal.embedded()) !== null && (await this.internal.embeddedCore()) !== null,
      internalAvailable: await this.internal.available(),
    });
    return decision.action === 'start' ? decision.kind : 'internal';
  }

  /** The core to use: the one that runs; the node's own when veldr-holders of
   * the instance are alive or this build carries the holder; in development,
   * auto takes the node's own when it has a veldr-holder, else
   * herdr-core, which the hub can upload when the build carries none. */
  async choose(pref: CoreChoice = 'auto', signal?: AbortSignal): Promise<CoreChoiceResult> {
    const { decision } = await this.decide(pref, signal);
    if (decision.action === 'adopt') return { kind: decision.kind, running: true };
    if (decision.action === 'start') return { kind: decision.kind, running: false };
    return { kind: await this.preferredKind(pref), running: false };
  }

  /** Whether a core answers, which, and the executables of both. */
  async status(signal?: AbortSignal, pref: CoreChoice = 'auto', inventory = false): Promise<HCStatus> {
    const h = await this.hello(signal);
    const kind = h ? kindOf(h) : await this.preferredKind(pref);
    const herdr = await this.herdr.facts();
    return {
      atomic_ensure: true,
      ...(inventory ? { inventory: await inventoryOf(this.instance, this.socket, h, LAYOUT_DOCUMENT, signal) } : {}),
      ...(kind === 'herdr-core' ? herdr : {}),
      running: h !== null,
      ...(h ? { version: h.version } : {}),
      session: this.session,
      socket: this.socket,
      kind,
      pty_holder: await this.internal.facts(),
      herdr_core: herdr,
    };
  }

  /** Runs f after the operations before it. */
  serialized<T>(f: () => Promise<T>): Promise<T> {
    const p = this.op.then(f, f);
    this.op = p.catch(() => {});
    return p;
  }

  /** Ends the core that runs and its programs; whether one ran. */
  async stop(signal?: AbortSignal): Promise<boolean> {
    // Acts on what the run directory holds: only the user's own (a command
    // line's stop has not been through a node's checks).
    makeRun(this.dirs.run);
    const state = await this.takeoverState(signal);
    switch (state.phase) {
      case 'adopted-legacy':
        // This is an explicit stop. A broken layout must not prevent an
        // administrator from shutting down a running legacy core.
        await this.carryOver(signal).catch((e) => this.logger(`termcore: carry over herdr-core's layout: ${(e as Error).message}`));
        signal?.throwIfAborted();
        await this.herdr.stop(signal);
        return true;
      case 'absent':
        if (!state.hasHolders) return false;
        await this.internal.stop(signal, state);
        return true;
      case 'occupied-unknown':
        throw new Fail(HCCode.StopFailed, 409, `terminal core socket is occupied (${state.reason})`);
      case 'adopted-internal':
        await this.internal.stop(signal, state);
        return true;
      default: {
        const _exhaustive: never = state;
        return _exhaustive;
      }
    }
  }

  /** Before herdr-core stops for good: its layout document goes to the
   * node's own core's state, and the next addresses there follow the ones
   * herdr-core gave, so that the layouts the clients keep name no terminal
   * the node's core starts later. */
  private async carryOver(signal?: AbortSignal): Promise<void> {
    const conn = await dialHC(this.socket, signal);
    let layout: unknown = null;
    let addresses: string[] = [];
    try {
      const doc = await conn.call<{ version: number; value?: unknown }>('doc.get', { name: LAYOUT_DOCUMENT }, { signal });
      const list = await conn.call<{ terminals?: Array<{ address: string }> }>('terminal.list', { all: true }, { signal });
      if (
        !Number.isSafeInteger(doc.version) ||
        doc.version < 0 ||
        (doc.version > 0 && doc.value === null) ||
        doc.value === undefined ||
        !Array.isArray(list.terminals) ||
        list.terminals.some((t) => typeof t?.address !== 'string' || !t.address)
      )
        throw new Error('incomplete terminal core snapshot');
      layout = doc.value;
      addresses = list.terminals.map((t) => t.address);
    } finally {
      conn.close();
    }
    const store = TermcoreStore.open(termcoreDbPath(this.dirs.base));
    try {
      store.importLegacyLayout(layout, addresses, signal);
    } finally {
      store.close();
    }
  }

  /** Whether another node serves the instance now: this one, which only
   * drains, starts no core any more. */
  get handedOver(): boolean {
    return this.phase === 'handed-over';
  }

  /** After the listener has yielded, even a timed-out detach is final. */
  retire(): void {
    this.phase = 'handed-over';
  }

  /** Only a handover from an observed running internal core may restore a
   * detached daemon. A hidden chat can be its only surviving terminal. */
  adopt(signal?: AbortSignal, mode: 'observe' | 'handover' = 'observe'): Promise<void> {
    return this.serialized(async () => {
      if (this.phase !== 'serving') return;
      const state = await this.takeoverState(signal);
      if (state.phase === 'adopted-legacy') return;
      if (mode === 'observe') await this.internal.adopt(state, signal);
      else await this.internal.ensureRunning(state, 'handover', signal);
    });
  }

  /** The node gives way to another. detach: to one of another build, whose
   * core adopts the terminals; one of the same build goes on with this core. */
  async handOver(detach: boolean, signal?: AbortSignal): Promise<void> {
    await this.serialized(async () => {
      if (signal?.aborted) return;
      if (detach) await this.internal.detach(signal);
      if (!signal?.aborted) this.retire();
    });
  }

  /** The node ends: its core runs on only for another node. */
  release(): void {
    this.internal.release();
  }
}
