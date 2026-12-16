// Where a machine's sessions are on screen, for the phones' lock-screen
// notifications (docs/features/53-mobile-pwa.md#notifications): re-exports the
// pure layout parser from ../lib/layout.ts (relative import so the Mobile PWA
// resolves it without backend's subpath map) and provides LayoutCache, which
// keeps each machine's placements until the layout changes (the terminal core's
// doc events, which a read over a followed connection is `watched` by) or, for
// a read nothing follows, a short while; bounded in machines, a failed read
// retried after a pause.
import { layoutPlacements, type LayoutPlacements } from '../lib/layout.ts';

export {
  CHAT_LAYOUT_VIEW_KIND,
  CHAT_WIRE_PLUGIN,
  TERMINAL_WIRE_PLUGIN,
  isTerminalPluginEnvelope,
  LAYOUT_DOCUMENT,
  isChatPluginEnvelope,
  layoutPlacements,
  layoutTerminalWorkspaces,
  makeChatLayoutView,
  parseChatLayoutView,
  placementOf,
  type ChatLayoutView,
  type ChatLayoutViewWire,
  type ChatPluginEnvelope,
  type LayoutPlacements,
  type Placement,
} from '../lib/layout.ts';

/** A machine's layout document as read. */
export interface LayoutRead {
  /** doc.get's answer, or the document's value. */
  readonly doc: unknown;
  /** The read came over a connection that follows the terminal core's
   * events: its changes are told (LayoutCache.invalidate) from then on. */
  readonly watched: boolean;
}

export interface LayoutCacheOptions {
  /** Reads machine's layout document; throws when it cannot. */
  readonly read: (machine: string, signal: AbortSignal) => Promise<LayoutRead>;
  /** Writes one line of log (the shape of ../lib/log.ts Logger, which this
   * module does not import: the Mobile PWA reads its layouts with it, and
   * that module's standard error logger is Node's). */
  readonly logger: (line: string) => void;
  readonly now?: () => number;
  /** How long a read may take (5 s). */
  readonly timeoutMs?: number;
  /** How long a watched read is kept at most (10 min). */
  readonly watchedMs?: number;
  /** How long a read nothing follows is kept (60 s). */
  readonly unwatchedMs?: number;
  /** How long after a failed read the next is tried (15 s). */
  readonly failedMs?: number;
  /** The most machines kept (256; the least recently used goes). */
  readonly maxMachines?: number;
}

interface Entry {
  /** null: unknown (unreadable, or of a shape this reading does not know). */
  readonly placements: LayoutPlacements | null;
  readonly until: number;
}

export class LayoutCache {
  private readonly o: LayoutCacheOptions;
  private readonly now: () => number;
  private readonly entries = new Map<string, Entry>();
  /** The reads in flight, by machine: one invalidated meanwhile is not kept. */
  private readonly reading = new Map<string, { stale: boolean }>();

  constructor(o: LayoutCacheOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
  }

  /** Forgets what was read of machine's layout (of every machine's without
   * one): it changed, or what follows its changes came or went. */
  invalidate(machine?: string): void {
    if (machine === undefined) {
      this.entries.clear();
      for (const r of this.reading.values()) r.stale = true;
      return;
    }
    this.entries.delete(machine);
    const r = this.reading.get(machine);
    if (r) r.stale = true;
  }

  /** Machine's placements; null when its layout cannot be read or is of a
   * shape this reading does not know (logged). */
  async placements(machine: string, signal?: AbortSignal): Promise<LayoutPlacements | null> {
    const now = this.now();
    const kept = this.entries.get(machine);
    if (kept && kept.until > now) {
      this.entries.delete(machine);
      this.entries.set(machine, kept);
      return kept.placements;
    }
    const mark = { stale: false };
    this.reading.set(machine, mark);
    let entry: Entry;
    try {
      const timeout = AbortSignal.timeout(this.o.timeoutMs ?? 5000);
      const read = await this.o.read(machine, signal ? AbortSignal.any([signal, timeout]) : timeout);
      const placements = layoutPlacements(read.doc);
      if (!placements)
        this.o.logger(`push: machine ${machine}: its layout is of a shape this version does not read; its sessions are notified`);
      const keep = !placements
        ? (this.o.failedMs ?? 15_000)
        : read.watched
          ? (this.o.watchedMs ?? 10 * 60_000)
          : (this.o.unwatchedMs ?? 60_000);
      entry = { placements, until: this.now() + keep };
    } catch (e) {
      if (signal?.aborted) return null;
      this.o.logger(`push: machine ${machine}: its layout cannot be read (${(e as Error).message}); its sessions are notified`);
      entry = { placements: null, until: this.now() + (this.o.failedMs ?? 15_000) };
    } finally {
      if (this.reading.get(machine) === mark) this.reading.delete(machine);
    }
    if (!mark.stale) {
      this.entries.delete(machine);
      this.entries.set(machine, entry);
      const max = this.o.maxMachines ?? 256;
      while (this.entries.size > max) {
        const oldest = this.entries.keys().next().value;
        if (oldest === undefined) break;
        this.entries.delete(oldest);
      }
    }
    return entry.placements;
  }
}
