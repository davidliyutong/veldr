// What agents made that the pages show in a tab of its workspace
// (CollabOpening): every agent start_agent or handoff starts and every
// terminal run_in_pane runs; nothing an agent makes is hidden. The layout
// belongs to the pages (docs/features/22-terminal-protocol.md), so the hub
// keeps each until a page put it there (done) or OPENING_TTL_MS passed, at
// most MAX_OPENINGS (the oldest go first), and tells the pages of each
// (event opening) and of each done (opening_done); a page that connects
// later reads them from the snapshot.
import { randomBytes } from 'node:crypto';
import type { CollabOpening } from '../../shared/types.ts';

export const OPENING_TTL_MS = 24 * 60 * 60_000;
export const MAX_OPENINGS = 200;

export class Openings {
  private readonly items = new Map<string, CollabOpening>();
  private readonly now: () => number;
  private readonly emit: (data: Record<string, unknown>, machine?: string, ownerUser?: string) => void;

  constructor(now: () => number, emit: (data: Record<string, unknown>, machine?: string, ownerUser?: string) => void) {
    this.now = now;
    this.emit = emit;
  }

  /** Keeps o for the pages and tells them. */
  add(o: Omit<CollabOpening, 'id' | 'at'>): CollabOpening {
    this.prune();
    const opening: CollabOpening = { ...o, id: `open_${randomBytes(8).toString('hex')}`, at: this.now() };
    this.items.set(opening.id, opening);
    for (const id of this.items.keys()) {
      if (this.items.size <= MAX_OPENINGS) break;
      this.items.delete(id);
    }
    this.emit({ kind: 'opening', opening }, opening.nodeId, opening.ownerUser);
    return opening;
  }

  /** The openings no page put in a layout yet, the oldest first. */
  list(): CollabOpening[] {
    this.prune();
    return [...this.items.values()];
  }

  get(id: string): CollabOpening | undefined {
    this.prune();
    const o = this.items.get(id);
    return o ? { ...o } : undefined;
  }

  /** A page put opening id in its machine's layout: the others drop it. */
  done(id: string): boolean {
    const o = this.items.get(id);
    if (!o) return false;
    this.items.delete(id);
    this.emit({ kind: 'opening_done', id }, o.nodeId, o.ownerUser);
    return true;
  }

  /** Drops the opening of an agent session that ended (its chat deleted):
   * no page opens a chat that is no more. */
  forgetSession(sessionId: string): void {
    for (const [id, o] of this.items) if (o.sessionId === sessionId) this.done(id);
  }

  /** Drops the openings of terminals of nodeId that were closed: no page
   * opens a terminal that is no more. */
  forgetTerminals(nodeId: string, terminalIds: readonly string[]): void {
    const gone = new Set(terminalIds);
    for (const [id, o] of this.items) if (o.nodeId === nodeId && o.terminalId !== undefined && gone.has(o.terminalId)) this.done(id);
  }

  /** Drops the openings of a node the hub forgot. */
  forgetNode(nodeId: string): void {
    for (const [id, o] of this.items) if (o.nodeId === nodeId) this.items.delete(id);
  }

  private prune(): void {
    const oldest = this.now() - OPENING_TTL_MS;
    for (const [id, o] of this.items) if (o.at < oldest) this.items.delete(id);
  }
}
