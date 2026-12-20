// A visible layout is not necessarily a revision that can be edited or used
// to forget local data. Only the current core's complete document can settle.
import type { Layout } from '../core/layout';
import type { SharedLayout } from '@workspace/hub-contract/layout';
import type { RunningProgram } from '@workspace/terminal/protocol';

/** An attached terminal pane can receive input. */
export interface ResumeTarget {
  readonly attached: boolean;
  type(text: string): void;
}

type Pending = { afterRead?: (layout: Layout) => void };
export type ResumeRequest = Pending & { pane: ResumeTarget; program: RunningProgram };

type Reply = (ok: boolean) => void;
export type WriteOutcome = 'committed' | 'rejected' | 'unknown';
export interface WriteReceipt {
  included(layout: Layout): boolean;
  finish(result: WriteOutcome): void;
}
type Writing = { kind: 'writing'; sent: Layout; next?: SharedLayout; waiters: Set<Reply> };
type Write = { kind: 'saved' | 'refused' } | Writing;
export type LayoutReply = { kind: 'saved'; version: unknown } | { kind: 'refused'; code?: string };
type Live = { kind: 'ready' | 'refreshing'; layout: Layout; confirmed: Layout; version: number; write: Write };
type Document =
  { kind: 'waiting' | 'opening'; prior?: Retained } | { kind: 'partial'; layout: Layout; version: number } | Live | { kind: 'retired' };
type Retained = { kind: 'offline' | 'hidden'; layout: Layout };
export type LayoutEntry = Retained | LayoutSession;

export function visibleLayout(entry?: LayoutEntry) {
  if (entry?.kind === 'live') return entry.visible;
  return entry?.kind === 'offline' ? entry.layout : undefined;
}

function waitForReply(waiters: Set<Reply>, signal?: AbortSignal, timeout?: number) {
  return new Promise<boolean>((resolve) => {
    const finish = (ok: boolean) => {
      if (!waiters.delete(finish)) return;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      resolve(ok);
    };
    const cancel = () => finish(false);
    const timer = timeout ? setTimeout(cancel, timeout) : undefined;
    waiters.add(finish);
    signal?.addEventListener('abort', cancel, { once: true });
  });
}

/** One core connection. A repeated snapshot can arrive while its previous
 * write is still being acknowledged. Only a disconnect retires that write. */
export class LayoutSession {
  readonly kind = 'live';
  private token = Symbol();
  private readonly terminalEpochs = new Map<string, number>();
  /** Old addresses awaiting replacement on this core alone. */
  readonly restoring = new Map<string, Pending>();
  /** Only the program started by this session can lose a placement race. */
  readonly replacements = new Map<string, { old: string; current: () => boolean }>();
  readonly resuming = new Map<string, ResumeRequest>();
  /** Restart events can precede the layout and reuse a pid. */
  readonly pendingRestarts = new Set<string>();
  private doc: Document;
  private sent: WriteReceipt[] = [];
  private queued: WriteReceipt[] = [];

  private announced = 0;
  // A failed write belongs to its base revision. Even a partial read or
  // another snapshot in this session cannot make that revision new again.
  private failed?: { version: number; kind: 'rejected' | 'uncertain' };
  private read?: { kind: 'reading' | 'failed' } | { kind: 'retry'; timer: ReturnType<typeof setTimeout> };
  private readonly loads = new Set<Reply>();

  constructor(prior?: Retained) {
    this.doc = { kind: 'waiting', prior };
  }

  get id(): symbol {
    return this.token;
  }

  terminalEpoch(address: string): number {
    return this.terminalEpochs.get(address) ?? 0;
  }

  bumpTerminal(address: string) {
    this.terminalEpochs.set(address, this.terminalEpoch(address) + 1);
  }

  get visible(): Layout | undefined {
    if (this.doc.kind === 'retired') return;
    return 'layout' in this.doc ? this.doc.layout : visibleLayout(this.doc.prior);
  }

  // Neither a lossy projection nor an unacknowledged edit may seed a new core.
  get previous() {
    if (this.doc.kind === 'partial' || this.doc.kind === 'retired') return;
    return 'confirmed' in this.doc ? this.doc.confirmed : this.doc.prior?.layout;
  }

  get awaitingSnapshot() {
    return this.doc.kind === 'waiting';
  }

  get available() {
    return this.doc.kind !== 'partial' && this.doc.kind !== 'retired' && this.read?.kind !== 'failed';
  }

  get ready() {
    return this.doc.kind === 'ready';
  }

  /** Reading the same revision after a failed write can restore the view.
   * It cannot authorize replaying automatic corrections or launches. */
  recovery(version: number) {
    return this.failed?.version === version ? this.failed.kind : 'fresh';
  }

  get canRestore() {
    return this.doc.kind === 'ready' && this.recovery(this.doc.version) === 'fresh';
  }

  get refused() {
    return !this.available || (this.doc.kind === 'ready' && this.doc.write.kind === 'refused');
  }

  get committed() {
    const doc = this.doc;
    if (doc.kind !== 'ready' || doc.write.kind !== 'saved' || doc.version < this.announced) return;
    // Version zero can still be a fallback from a previous core.
    if (doc.version || this.canRestore) return doc.version;
  }

  get writing() {
    const d = this.doc;
    return (d.kind === 'ready' || d.kind === 'refreshing') && d.write.kind === 'writing' ? d.write : undefined;
  }

  /** The first subscription and every subsequent refresh can have several
   * callers. A disconnect cancels them even before the first snapshot. */
  whenReady(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted || !this.available) return Promise.resolve(false);
    if (this.ready) return Promise.resolve(true);
    return waitForReply(this.loads, signal, 30_000);
  }

  whenWritten(signal?: AbortSignal) {
    if (signal?.aborted) return Promise.resolve(false);
    const writing = this.writing;
    return writing ? waitForReply(writing.waiters, signal) : Promise.resolve(this.ready && !this.refused);
  }

  /** Delegated reads are tied to this document through write batches and
   * follow-up reads. No other machine's render can settle the request. */
  async whenSynchronized(signal: AbortSignal): Promise<boolean> {
    if (!('write' in this.doc)) return false;
    while (!signal.aborted && !this.refused) {
      if (this.committed !== undefined) return true;
      if (this.writing) await this.whenWritten(signal);
      else if (this.ready || !(await this.whenReady(signal))) return false;
    }
    return false;
  }

  private finishLoads(ok: boolean) {
    for (const finish of this.loads) finish(ok);
  }

  /** A terminal can start or a session be confirmed during a snapshot
   * refresh. Consume the result against the next complete document. */
  withLayout(request: Pending, use: (layout: Layout) => void) {
    if (this.doc.kind === 'ready') use(this.doc.layout);
    else request.afterRead = use;
  }

  resumeDeferred() {
    for (const request of [...this.restoring.values(), ...this.resuming.values()]) {
      if (this.doc.kind !== 'ready') return;
      const use = request.afterRead;
      delete request.afterRead;
      use?.(this.doc.layout);
    }
  }

  /** A subsequent snapshot on the same connection follows missed events:
   * rotate the session token so pending confirmations do not carry across. */
  snapshot() {
    if (!this.awaitingSnapshot) this.token = Symbol();
    this.refresh();
  }

  refresh() {
    if (this.doc.kind === 'waiting') this.doc.kind = 'opening';
    if (this.doc.kind === 'ready') this.doc = { ...this.doc, kind: 'refreshing' };
    this.cancelRead();
  }

  announce(version: number) {
    if (!Number.isSafeInteger(version) || version <= this.announced || this.awaitingSnapshot) return false;
    this.announced = version;
    return !this.writing && (!('version' in this.doc) || version > this.doc.version);
  }

  /** A new request or local write makes all prior responses and retries stale. */
  beginRead() {
    if (this.writing || this.awaitingSnapshot || this.doc.kind === 'retired') return;
    this.refresh();
    const request = { kind: 'reading' as const };
    this.read = request;
    return () => request === this.read;
  }

  private cancelRead() {
    if (this.read?.kind === 'retry') clearTimeout(this.read.timer);
    this.read = undefined;
  }

  retry(tries: number, load: () => void) {
    this.cancelRead();
    if (tries > 6) {
      this.read = { kind: 'failed' };
      this.finishLoads(false);
      return;
    }
    this.read = { kind: 'retry', timer: setTimeout(load, Math.min(8_000, 500 * 2 ** (tries - 1))) };
  }

  accepts(version: unknown): version is number {
    return (
      typeof version === 'number' &&
      Number.isSafeInteger(version) &&
      version >= this.announced &&
      (!('version' in this.doc) || version >= this.doc.version)
    );
  }

  receive(version: number, layout: Layout, kind: 'partial' | 'complete') {
    this.cancelRead();
    this.doc =
      kind === 'partial' ? { kind, layout, version } : { kind: 'ready', layout, confirmed: layout, version, write: { kind: 'saved' } };
    this.finishLoads(kind === 'complete');
  }

  /** Reproject the same structure, also while it is being refreshed.
   * A local change never queues a follow-up write or settles a receipt. */
  navigate(layout: Layout) {
    const doc = this.doc;
    if (doc.kind === 'retired') return false;
    if (!('layout' in doc)) {
      if (doc.prior?.kind !== 'offline') return false;
      doc.prior.layout = layout;
      return true;
    }
    if ('confirmed' in doc && doc.layout === doc.confirmed) doc.confirmed = layout;
    doc.layout = layout;
    return true;
  }

  /** Immutable edits replace the outgoing value. Queue only the newest
   * layout and retain the same waiters until the whole batch finishes. */
  change(layout: Layout, value: SharedLayout, receipt?: WriteReceipt) {
    if (this.doc.kind !== 'ready') return;
    this.doc.layout = layout;
    if (this.doc.write.kind === 'writing') {
      this.doc.write.next = value;
      if (receipt) this.queued.push(receipt);
      return;
    }
    if (receipt) this.sent.push(receipt);
    this.cancelRead();
    this.doc.write = { kind: 'writing', sent: layout, waiters: new Set() };
    return { value, version: this.doc.version };
  }

  reply(result: LayoutReply) {
    const doc = this.doc;
    if ((doc.kind !== 'ready' && doc.kind !== 'refreshing') || doc.write.kind !== 'writing') return;
    const { sent, next, waiters } = doc.write;
    const version = result.kind === 'saved' ? result.version : undefined;
    // An announcement may overtake the response. The receipt still
    // acknowledges this write, even if the session needs a newer snapshot.
    const committed = typeof version === 'number' && Number.isSafeInteger(version) && version > doc.version;
    const saved = committed && this.accepts(version);
    const definite = result.kind === 'refused' && (result.code === 'conflict' || result.code === 'refused');
    for (const r of this.sent.splice(0)) r.finish(committed ? 'committed' : definite ? 'rejected' : 'unknown');
    for (const r of this.queued.splice(0)) {
      if (saved && next && r.included(doc.layout)) this.sent.push(r);
      else r.finish('rejected');
    }
    if (saved) {
      this.failed = undefined;
      doc.version = version;
      doc.confirmed = next ? sent : doc.layout;
      if (next) {
        doc.write = { kind: 'writing', sent: doc.layout, waiters };
        return { kind: 'again' as const, value: next, version: doc.version };
      }
    }
    const conflict = result.kind === 'refused' && result.code === 'conflict';
    if (!saved) {
      this.failed = { version: doc.version, kind: definite ? 'rejected' : 'uncertain' };
    }
    doc.write = { kind: saved ? 'saved' : 'refused' };
    const reload =
      doc.kind === 'refreshing' ||
      this.announced > doc.version ||
      (!saved && (result.kind === 'saved' || conflict || this.replacements.size > 0));
    if (reload) this.refresh();
    return { kind: 'finished' as const, waiters, saved, reload };
  }

  retire() {
    this.cancelRead();
    const writing = this.writing;
    this.doc = { kind: 'retired' };
    for (const r of this.sent.splice(0)) r.finish('unknown');
    for (const r of this.queued.splice(0)) r.finish('rejected');
    this.terminalEpochs.clear();
    this.restoring.clear();
    this.replacements.clear();
    this.resuming.clear();
    this.pendingRestarts.clear();
    this.finishLoads(false);
    for (const finish of writing?.waiters ?? []) finish(false);
  }
}
