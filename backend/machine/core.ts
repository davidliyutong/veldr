// The instance's terminal core on this host (docs/features/21-terminal-core.md).
// Two serve the hc protocol on <run>/hc.sock: the node's own (InternalCore:
// one detached pty-holder per terminal, the node serving the protocol), the
// default, and herdr-core (HerdrCore), kept as a fallback until a future
// release removes it.
// Whichever answers on the socket is adopted, whatever the hub asks for:
// starting the other over it would leave its terminals unreachable. Which
// one runs is never stored; the socket and the pty-holders tell. The core
// and its programs belong to the user's account, not to the node: they keep
// running when the node exits, until the stop action, which only an
// instance's own command gives (`node stop --terminal-core`, op hc stop).
import { connect } from 'node:net';
import { join } from 'node:path';
import { SLUG } from '#shared/lib/brand.ts';
import { discard, type Logger } from '#shared/lib/log.ts';
import * as hostid from '#shared/host/hostid.ts';
import { makeRun, type Dirs } from '#shared/host/hostdirs.ts';
import type { CoreChoice, CoreKind, HCStatus } from '#shared/proto/agentproto/index.ts';
import { coreKindOf, probe, type Hello } from '#shared/proto/hc/index.ts';
import type { Carried } from './exefile.ts';
import { HerdrCore } from './herdrcore.ts';
import { dialHC } from './hidden.ts';
import { InternalCore } from './termcore/backend.ts';
import { TermcoreStore, termcoreDbPath } from './termcore/store.ts';

/** The clients' layout of the terminals, a document of the core
 * (web/src/term/layout.ts LAYOUT_DOCUMENT). */
const LAYOUT_DOCUMENT = 'layout';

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
  /** Gives the pty-holder this build carries (tests give another). */
  carryPtyHolder?: () => Carried | null;
  /** A pty-holder to run instead of the installed one. */
  ptyHolderBin?: string;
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
  /** A new herdr-core executable has replaced the running core's and needs
   * a restart. */
  pendingRestart = '';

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
      holderBin: o.ptyHolderBin,
      env: o.env,
      answering: async () => (await this.hello()) !== null,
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
    if (this.internal.running) return 'internal';
    const h = await this.hello(signal);
    return h ? kindOf(h) : null;
  }

  /** The core to use: the one that runs; the node's own when pty-holders of
   * the instance are alive (it adopts them); else the one pref asks for,
   * auto taking the node's own when this build has a pty-holder, else
   * herdr-core, which the hub can upload when the build carries none. */
  async choose(pref: CoreChoice = 'auto', signal?: AbortSignal): Promise<CoreChoiceResult> {
    const now = await this.running(signal);
    if (now) return { kind: now, running: true };
    if (await this.internal.hasHolders()) return { kind: 'internal', running: false };
    if (pref === 'internal' || pref === 'herdr-core') return { kind: pref, running: false };
    if (await this.internal.available()) return { kind: 'internal', running: false };
    return { kind: 'herdr-core', running: false };
  }

  /** Whether a core answers, which, and the executables of both. */
  async status(signal?: AbortSignal, pref: CoreChoice = 'auto'): Promise<HCStatus> {
    const h = await this.hello(signal);
    const kind = h ? kindOf(h) : (await this.choose(pref, signal)).kind;
    const herdr = await this.herdr.facts();
    return {
      atomic_ensure: true,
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

  /** Ends the core that runs and its programs; whether one ran. The node's
   * own is started first when pty-holders are alive without it, so that
   * they end too. */
  async stop(signal?: AbortSignal): Promise<boolean> {
    // Acts on what the run directory holds: only the user's own (a command
    // line's stop has not been through a node's checks).
    makeRun(this.dirs.run);
    if (!this.internal.running) {
      const now = await this.running(signal);
      if (now === 'herdr-core') {
        await this.carryOver(signal).catch((e) => this.logger(`termcore: carry over herdr-core's layout: ${(e as Error).message}`));
        await this.herdr.stop(signal);
        return true;
      }
      if (now === null && !(await this.internal.hasHolders())) return false;
      await this.internal.start();
    }
    await this.internal.stop();
    return true;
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
      layout = (await conn.call<{ value?: unknown }>('doc.get', { name: LAYOUT_DOCUMENT }, { signal })).value ?? null;
      addresses = ((await conn.call<{ terminals?: Array<{ address: string }> }>('terminal.list', {}, { signal })).terminals ?? []).map(
        (t) => t.address,
      );
    } finally {
      conn.close();
    }
    const store = TermcoreStore.open(termcoreDbPath(this.dirs.base));
    try {
      for (const a of addresses) store.ensureNextAddressAbove(a);
      if (layout !== null) store.setDoc(LAYOUT_DOCUMENT, layout);
    } finally {
      store.close();
    }
  }

  /** Lets go of the node's own core without ending its terminals (the node
   * ends or hands over). */
  async close(): Promise<void> {
    await this.internal.detach();
  }
}
