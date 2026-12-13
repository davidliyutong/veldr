// What agents did through the collaboration tools, for the pages' Activity
// view (docs/features/47-agent-collab.md): each call's agent, tool, the
// agent, terminal, file or browser view it was about (a browser pane says
// from it that an agent drives its page, docs/features/48) and whether it
// was done or why not,
// and for a message what became of its delivery (queued for its receiver,
// taken by a call that waited, or why it waits); and each delivery of
// messages the hub ended (tool WAKE_ACTIVITY: the agent woken, the first
// message's sender, how it went in, whether it completed). What a call
// carried (messages, text typed, commands, URLs) is not kept.
// In the hub's memory only: at most MAX_ACTIVITY entries for
// ACTIVITY_TTL_MS, the oldest go first; the pages are told each entry
// (event activity) and read the recent ones from the snapshot.
import { randomBytes } from 'node:crypto';

export const MAX_ACTIVITY = 500;
/** The tool of an entry that tells a delivery of messages ended. */
export const WAKE_ACTIVITY = 'wake';
export const ACTIVITY_TTL_MS = 24 * 60 * 60_000;

export interface ActivityEntry {
  id: string;
  at: number;
  /** The agent session that called. */
  sessionId: string;
  nodeId: string;
  workspaceId: string;
  /** Authenticated hub user who owns the session behind this activity entry. */
  ownerUser?: string;
  tool: string;
  /** The agent session the call was about (a message's receiver, the
   * agent started, stopped or deleted). */
  agent?: string;
  /** The terminal it was about. */
  terminal?: string;
  /** The file it was about. */
  path?: string;
  /** The browser view it was about (`<machine>|<pane id>`): the page an
   * agent drives, which its pane says while it does. */
  view?: string;
  ok: boolean;
  /** Why not: the failure's code (approval_denied, permission_denied, …). */
  error?: string;
  /** A message's delivery: what became of it so far (delivery.ts's
   * DeliveryStatus: queued, delivered_to_waiter, wake_off, …). */
  delivery?: string;
  /** How a delivery the hub ended went in (MessageVia: turn, steer, queue,
   * interrupt). */
  via?: string;
}

const str = (v: unknown) => (typeof v === 'string' && v ? v.slice(0, 256) : undefined);

/** The tools about one browser view (open_browser answers the view it made). */
const BROWSER_TOOLS: ReadonlySet<string> = new Set(['open_browser', 'read_browser', 'browser_act', 'browser_takeover_status']);

/** The agent, terminal, file or browser view a call of tool with args (and
 * its result) was about. */
export function subjectOf(
  tool: string,
  args: Record<string, unknown>,
  result: unknown,
): Pick<ActivityEntry, 'agent' | 'terminal' | 'path' | 'view'> {
  const res = typeof result === 'object' && result !== null ? (result as Record<string, unknown>) : {};
  const agent =
    tool === 'start_agent'
      ? str(res.sessionId)
      : tool === 'handoff'
        ? (str(args.targetSessionId) ?? str(res.targetSessionId))
        : (str(args.toSessionId) ?? str(args.sessionId) ?? str(res.toSessionId));
  const terminal = str(args.terminalId) ?? (tool === 'run_in_pane' ? str(res.terminalId) : undefined);
  const path = tool === 'open_file' || tool === 'open_preview' ? str(args.path) : undefined;
  const view = BROWSER_TOOLS.has(tool) ? (str(args.viewId) ?? str(res.viewId)) : undefined;
  return { ...(agent ? { agent } : {}), ...(terminal ? { terminal } : {}), ...(path ? { path } : {}), ...(view ? { view } : {}) };
}

/** The delivery status of a message tool's result. */
export function deliveryOf(result: unknown): Pick<ActivityEntry, 'delivery'> {
  const status = typeof result === 'object' && result !== null ? str((result as { delivery?: unknown }).delivery) : undefined;
  return status ? { delivery: status } : {};
}

export class Activity {
  private readonly items: ActivityEntry[] = [];
  private readonly now: () => number;
  private readonly emit: (data: Record<string, unknown>, machine?: string, ownerUser?: string) => void;

  constructor(now: () => number, emit: (data: Record<string, unknown>, machine?: string, ownerUser?: string) => void) {
    this.now = now;
    this.emit = emit;
  }

  add(e: Omit<ActivityEntry, 'id' | 'at'>): void {
    const entry: ActivityEntry = { ...e, id: `act_${randomBytes(8).toString('hex')}`, at: this.now() };
    this.items.push(entry);
    this.prune();
    this.emit({ kind: 'activity', entry }, entry.nodeId, entry.ownerUser);
  }

  /** The entries kept, the oldest first. */
  list(): ActivityEntry[] {
    this.prune();
    return [...this.items];
  }

  private prune(): void {
    const oldest = this.now() - ACTIVITY_TTL_MS;
    let drop = Math.max(0, this.items.length - MAX_ACTIVITY);
    while (drop < this.items.length && this.items[drop]!.at < oldest) drop++;
    if (drop) this.items.splice(0, drop);
  }
}
