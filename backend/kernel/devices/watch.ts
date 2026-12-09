// Which machines' terminal agents the hub observes for its remote devices
// (docs/features/53-mobile-pwa.md#notifications). A coding agent CLI in a
// terminal is detected only while something follows its machine's terminal
// core (the terminals feature's backend, docs/features/25-agent-detection.md);
// a desktop window follows the machines it shows, but a phone shows its home
// list from /ws and its lock-screen notifications while it is not connected
// at all. So the hub follows a machine itself while
//   - a device of a user who may view the machine's terminals has an open
//     hublink session (a phone's home list and its banners, a remote desktop
//     app's notifications), or
//   - a phone of a user who may view the machine's terminals as a mobile
//     client has an enabled push target, and the hub's notifications can
//     leave (a Cloud has the hub signed in);
// and lets it go once neither holds. One observer per machine; what the
// terminals feature does for it (a connection to a terminal core that runs,
// never starting one, its retries) is that feature's.
import type { Logger } from '#shared/lib/log.ts';
import { Caller } from '../access/caller.ts';
import type { Access } from '../access/index.ts';
import type { DeviceClass } from '../access/types.ts';
import type { Machines } from '../machines/manager.ts';
import type { PairedDevices } from './index.ts';

/** Optional fallback recheck interval (ms) when explicitly requested by tests. */
export const AGENT_WATCH_RECHECK_MS = 30_000;

export interface AgentWatchOptions {
  readonly devices: PairedDevices;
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
  readonly recheckMs?: number;
}

export class AgentWatch {
  private readonly o: AgentWatchOptions;
  private readonly held = new Map<string, () => void>();
  private readonly stops: Array<() => void> = [];
  private readonly timer?: ReturnType<typeof setInterval>;
  private closed = false;
  private updating = false;
  private again = false;

  constructor(o: AgentWatchOptions) {
    this.o = o;
    const update = () => this.update();
    this.stops.push(
      o.devices.onPushChange(update),
      o.access.onChange(update),
      o.machines.subscribe({ state: update }),
      o.onSessions?.(update) ?? (() => {}),
    );
    if (o.recheckMs !== undefined && o.recheckMs > 0) {
      this.timer = setInterval(update, o.recheckMs);
      this.timer.unref?.();
    }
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
    if (this.timer !== undefined) clearInterval(this.timer);
    for (const stop of this.stops.splice(0)) stop();
    for (const release of this.held.values()) release();
    this.held.clear();
  }

  /** The enabled machines whose terminals a user of a device that needs
   * them may view, as that device's class. */
  private wanted(): Set<string> {
    const { devices, access } = this.o;
    const who = new Map<string, { user: string; deviceClass: DeviceClass }>();
    const add = (user: string, deviceClass: DeviceClass) => who.set(`${user}\0${deviceClass}`, { user, deviceClass });
    if (this.o.canNotify()) for (const t of devices.pushTargets()) add(t.device.user, 'mobile');
    for (const id of this.o.online()) {
      const d = devices.get(id);
      if (d) add(d.user, d.deviceClass);
    }
    const out = new Set<string>();
    if (who.size === 0) return out;
    const callers = [...who.values()].map((w) => new Caller(access, { user: w.user }, 'remote', w.deviceClass));
    for (const m of this.o.machines.list()) {
      if (!m.spec().enabled) continue;
      if (callers.some((c) => c.machineLevel(m.id, 'terminal') !== undefined)) out.add(m.id);
    }
    return out;
  }
}
