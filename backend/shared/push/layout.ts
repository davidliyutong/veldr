// Where a machine's sessions are on screen, for the phones' lock-screen
// notifications (docs/features/53-mobile-pwa.md#notifications): the terminals
// and chats in the panes of the machine's layout, the document `layout` of its
// terminal core that every client shares (web/src/term/layout.ts,
// docs/features/22-terminal-protocol.md), and whether a tab or workspace that
// holds them is muted.
//
//   - layoutPlacements reads a document tolerantly and only what it needs: a
//     terminal leaf {terminal}, a chat pane {view: {plugin: chat, kind: chat,
//     chat}}, the children of any other node, `muted: true` of tabs and
//     workspaces. A document never written has no panes; a value of a shape
//     it does not know is null: unknown, and the caller notifies (a phone is
//     rather told once too often than not told of an approval).
//   - LayoutCache keeps each machine's placements until the layout changes
//     (the terminal core's doc events, which a read over a followed
//     connection is `watched` by) or, for a read nothing follows, a short
//     while; bounded in machines, a failed read retried after a pause.

/** The terminal core's document that holds a machine's layout. */
export const LAYOUT_DOCUMENT = 'layout';

/** For each terminal address and chat id in a layout's panes: whether one of
 * its panes is in a tab and workspace neither of which is muted. */
export interface LayoutPlacements {
  readonly terminals: ReadonlyMap<string, boolean>;
  readonly chats: ReadonlyMap<string, boolean>;
}

/** Where a session is: in an unmuted pane, only in muted ones, in none. */
export type Placement = 'shown' | 'muted' | 'unplaced';

/** How deep a pane tree is walked. */
const MAX_DEPTH = 64;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The placements a layout document holds: doc.get's answer ({name, version,
 * value}) or its value. A document never written (value null) has no panes;
 * a value of no shape this reading knows (neither the version 2 workspaces
 * nor the version 1 tabs) is null. */
export function layoutPlacements(doc: unknown): LayoutPlacements | null {
  const value = isObject(doc) && 'value' in doc && !('workspaces' in doc) && !('tabs' in doc) ? doc.value : doc;
  const terminals = new Map<string, boolean>();
  const chats = new Map<string, boolean>();
  if (value === null || value === undefined) return { terminals, chats };
  if (!isObject(value)) return null;
  const place = (into: Map<string, boolean>, key: string, shown: boolean) => into.set(key, (into.get(key) ?? false) || shown);
  const walk = (node: unknown, shown: boolean, depth: number): void => {
    if (!isObject(node) || depth > MAX_DEPTH) return;
    if (typeof node.terminal === 'string' && node.terminal) return void place(terminals, node.terminal, shown);
    const view = node.view;
    if (isObject(view)) {
      if (view.plugin === 'chat' && view.kind === 'chat' && typeof view.chat === 'string' && view.chat) place(chats, view.chat, shown);
      return;
    }
    if (Array.isArray(node.children)) for (const c of node.children) walk(c, shown, depth + 1);
  };
  const tabs = (list: unknown, workspaceMuted: boolean) => {
    if (!Array.isArray(list)) return;
    for (const tab of list) if (isObject(tab)) walk(tab.root, !workspaceMuted && tab.muted !== true, 0);
  };
  if (Array.isArray(value.workspaces)) {
    // As the clients read it: a workspace whose id an earlier one has is none.
    const seen = new Set<string>();
    for (const ws of value.workspaces) {
      if (!isObject(ws)) continue;
      if (typeof ws.id === 'string' && ws.id) {
        if (seen.has(ws.id)) continue;
        seen.add(ws.id);
      }
      tabs(ws.tabs, ws.muted === true);
    }
    return { terminals, chats };
  }
  if (Array.isArray(value.tabs)) {
    tabs(value.tabs, false);
    return { terminals, chats };
  }
  return null;
}

/** Where a terminal (by its address) or a chat (by its id) is in a layout. */
export function placementOf(p: LayoutPlacements, session: { readonly terminal?: string; readonly chatId?: string }): Placement {
  const shown = session.terminal ? p.terminals.get(session.terminal) : session.chatId ? p.chats.get(session.chatId) : undefined;
  return shown === undefined ? 'unplaced' : shown ? 'shown' : 'muted';
}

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
