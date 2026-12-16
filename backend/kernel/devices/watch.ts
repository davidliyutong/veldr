// A connected device or enabled push destination needs terminal agent updates
// even when no desktop pane is watching. Observe only enabled machines.
import type { Logger } from '#shared/lib/log.ts';
import type { Access } from '../access/index.ts';
import type { Machines } from '../machines/manager.ts';

export interface AgentWatchOptions {
  readonly access: Access;
  readonly machines: Machines;
  /** The ids of the paired devices with an open hublink session
   * (HublinkServer.onlineDeviceIds). */
  readonly online: () => readonly string[];
  /** Calls fn when a device's sessions changed (HublinkServer.onPresence);
   * returns what stops it. */
  readonly onSessions?: (fn: () => void) => () => void;
  /** Whether the hub's notifications can leave (a Cloud has it signed in):
   * without, the push targets need no observer. */
  readonly canNotify: () => boolean;
  /** Follows a machine's terminal agents until the function returned is
   * called (the terminals feature's observe). */
  readonly observe: (machine: string) => () => void;
  readonly logger: Logger;
}

export class AgentWatch {
  private readonly o: AgentWatchOptions;
  private readonly held = new Map<string, () => void>();
  private readonly stops: Array<() => void> = [];
  private closed = false;
  private updating = false;
  private again = false;

  constructor(o: AgentWatchOptions) {
    this.o = o;
    const update = () => this.update();
    this.stops.push(
      o.access.devices.onPushChange(update),
      o.access.onChange(({ kind }) => {
        if (kind === 'remote') update();
      }),
      o.machines.subscribe({ state: update }),
      o.onSessions?.(update) ?? (() => {}),
    );
    this.update();
  }

  /** The machines observed now, sorted. */
  observed(): string[] {
    return [...this.held.keys()].sort();
  }

  /** Decides again which machines are observed. A change it causes (a
   * machine's state, told at once) decides again once it is done. */
  update(): void {
    if (this.closed) return;
    if (this.updating) {
      this.again = true;
      return;
    }
    this.updating = true;
    try {
      do {
        this.again = false;
        this.step();
      } while (this.again && !this.closed);
    } finally {
      this.updating = false;
    }
  }

  private step(): void {
    let want: Set<string>;
    try {
      want = this.wanted();
    } catch (e) {
      this.o.logger(`agent watch: ${(e as Error).message}`);
      return;
    }
    for (const [m, release] of this.held) {
      if (want.has(m)) continue;
      this.held.delete(m);
      release();
    }
    for (const m of want) if (!this.held.has(m)) this.held.set(m, this.o.observe(m));
  }

  /** Stops observing every machine. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const stop of this.stops.splice(0)) stop();
    for (const release of this.held.values()) release();
    this.held.clear();
  }

  private wanted(): Set<string> {
    const {
      access: { devices },
      online,
      canNotify,
      machines,
    } = this.o;
    if (!online().some((id) => devices.get(id)) && !(canNotify() && devices.pushTargets().length)) return new Set();
    return new Set(
      machines
        .list()
        .filter((m) => m.spec().enabled)
        .map((m) => m.id),
    );
  }
}
