// The machines' backends and the clients of /api/v1/term: a backend per
// machine a client or the hub followed, kept until the machine is removed or
// the hub stops; a client per channel. The hub follows a machine itself
// (observe) to have its terminals' agents detected while no client does.
import { Pending } from '../../../backend/plugin-api/async.ts';
import type { Logger } from '../../../backend/plugin-api/log.ts';
import type { CoreChoice } from '../../../backend/plugin-api/agentproto.ts';
import type { Audit } from '../../../backend/plugin-api/log.ts';
import { CloseCode, type Channel, type ChannelHandlers } from '../../../backend/plugin-api/channels.ts';
import type { Machine } from '../../../backend/plugin-api/machines.ts';
import type { PluginMachines } from '../../../backend/plugin-api/plugin.ts';
import type { PresenceArbitrator } from '../../../backend/plugin-api/channels.ts';
import { Backend } from './backend.ts';
import { TermClient, type TermPeer, type ClientDeps } from './client.ts';
import type { HCSource } from './lifecycle.ts';
import type { Timing } from './timing.ts';

export interface SwitchboardDeps {
  signal: AbortSignal;
  machines: Pick<PluginMachines, 'get' | 'publishAgent'>;
  logger: Logger;
  audit: Audit;
  presence?: Pick<PresenceArbitrator, 'touchImplicitDesktopInput'> & Partial<Pick<PresenceArbitrator, 'removeDesktopSession'>>;
  hc?: HCSource;
  embeddedHC?: (os: string, arch: string) => Promise<string | null>;
  paneEnv: (m: Machine, o?: { gpu?: string }) => Record<string, string> | undefined;
  sshEnv: (m: Machine) => Record<string, string> | null;
  workspaceEnv?: ClientDeps['workspaceEnv'];
  sessions: () => boolean;
  onSessionsChange: (changed: () => void) => () => void;
  onReady?: (m: Machine, ready: boolean) => void;
  onDoc?: (machine: string, name?: string) => void;
  coreChoice?: (m: Machine) => CoreChoice;
  timing: Timing;
  maxBuffered: number;
}

export class Switchboard {
  private readonly backends = new Map<string, Backend>();
  private readonly clients = new Set<TermClient>();
  /** How many of the hub's observers follow each machine (observe). */
  private readonly observers = new Map<string, number>();
  /** Ends with the hub: every backend's connection, every client. */
  private readonly work = new Pending();
  private readonly d: SwitchboardDeps;

  constructor(d: SwitchboardDeps) {
    this.d = d;
  }

  /** A machine's backend, created on first use. */
  backend(id: string): Backend {
    let b = this.backends.get(id);
    if (!b) {
      b = new Backend(id, { ...this.d, work: this.work });
      this.backends.set(id, b);
      if (this.observers.has(id)) b.setHeld(true);
    }
    return b;
  }

  /** Follows machine id for the hub until the function returned is called:
   * its backend keeps its connection to a terminal core that runs, and the
   * detection of its agents, also without clients (Backend.setHeld). One
   * backend per machine, whatever the number of observers; a machine
   * removed and added again under the same id is followed again. */
  observe(id: string): () => void {
    this.observers.set(id, (this.observers.get(id) ?? 0) + 1);
    if (!this.d.signal.aborted) this.backend(id).setHeld(true);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const n = (this.observers.get(id) ?? 1) - 1;
      if (n > 0) return void this.observers.set(id, n);
      this.observers.delete(id);
      this.backends.get(id)?.setHeld(false);
    };
  }

  /** A machine's backend; undefined when it has none. */
  existing(id: string): Backend | undefined {
    return this.backends.get(id);
  }

  /** Drops the backend of a removed machine: its connection to the
   * terminal core closes and its clients no longer count it as subscribed,
   * so a machine added again under the same id starts afresh. */
  forget(id: string): void {
    const b = this.backends.get(id);
    this.backends.delete(id);
    b?.close();
    // Observed still: a machine added again under the id is followed.
    if (this.observers.has(id) && !this.d.signal.aborted) this.backend(id);
  }

  /** Ends a backend's wait before its next try (its machine connected). */
  wakeUp(id: string): void {
    this.backends.get(id)?.wakeUp();
  }

  /** Clears a prior UI stop when a disabled machine is enabled again, and
   * wakes its backend. */
  enable(id: string): void {
    this.backends.get(id)?.resetStopped();
  }

  /** Adopts a channel of /api/v1/term of caller. */
  connect(ch: Channel, caller: TermPeer): ChannelHandlers {
    const c = new TermClient(ch, caller, { ...this.d, work: this.work, backend: (id) => this.backend(id) });
    const h = c.handlers();
    if (this.d.signal.aborted) {
      queueMicrotask(() => c.close());
      return h;
    }
    this.clients.add(c);
    return {
      message: h.message,
      close: (code, reason) => {
        this.clients.delete(c);
        h.close?.(code, reason);
      },
    };
  }

  /** Where `<slug> open` in machine's terminal shows files (Op.TermOpen):
   * the client that typed into the terminal last, when its window may show
   * them (TermClient.opensFiles); else a window of that client's user that
   * may (its other window showing the terminal, the one that typed last
   * there first, else one following the machine: the user's desktop for a
   * phone). Never another user's: a terminal several users see opens files
   * for the one who typed. With when the typist typed (performance.now());
   * undefined when no client typed into the terminal or none of its user's
   * windows may show the files. */
  opener(machine: string, terminal: string): { client: TermClient; typed: number } | undefined {
    let typist: TermClient | undefined;
    let typed = 0;
    for (const c of this.clients) {
      const at = c.typedAt(machine, terminal);
      if (at > typed) [typist, typed] = [c, at];
    }
    if (!typist) return undefined;
    if (typist.opensFiles()) return { client: typist, typed };
    const same = [...this.clients].filter((c) => c !== typist && c.user === typist.user && c.opensFiles());
    const showing = same
      .filter((c) => c.shows(machine, terminal))
      .sort((a, b) => b.typedAt(machine, terminal) - a.typedAt(machine, terminal));
    const client = showing[0] ?? same.find((c) => c.follows(machine));
    return client ? { client, typed } : undefined;
  }

  /** The hub stops: the backends close their connections, the clients
   * their channels. */
  async close(): Promise<void> {
    for (const c of this.clients) c.close(CloseCode.GoingAway);
    await this.work.idle();
  }
}
