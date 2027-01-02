// Ordered journal-backed event flow, live delta streaming, and subscriber fan-out.
import * as chat from '../../../../../backend/shared/proto/chatproto/index.ts';
import { capStderr, fit, hasStderr, lineOf } from '../events.ts';
import { msOf, timeOf, type Journal, type Row, type Stored } from '../journal.ts';
import type { Subscriber } from '../subscriber.ts';
import type { ChatLifecycle } from './lifecycle.ts';
import { MAX_BACKLOG, MAX_LIVE_BYTES, MAX_LIVE_EVENTS, now } from './policy.ts';

/** An entry of the chat's way to its connections: a line, and for a stored
 * event its sequence number until the journal took it. */
export interface Out {
  line: string;
  seq?: number;
  done: boolean;
  epoch: number;
  liveBytes?: number;
  /** Delivered even to subscribers paused in historical `around` browsing mode. */
  control?: boolean;
}

/** What the chat's row says of its last event: as stored, and as made. */
export interface Mark {
  seq: number;
  historyAfter: string;
  turnEnd: number;
}

/** What an emit did: whether the event is stored as it is (its strings cut,
 * maybe), false when it was left out, replaced by a notice that it was too
 * large, or not stored at all; and once the journal answered, whether it
 * was stored. */
export interface Emitted {
  asIs: boolean;
  stored: Promise<boolean>;
}

export const NOT: Emitted = { asIs: false, stored: Promise.resolve(false) };

/** Host callbacks required by ChatFlow when events persist, fail, or trim. */
export interface FlowHost {
  readonly id: string;
  readonly row: Row;
  readonly journal: Journal;
  readonly lifecycle: ChatLifecycle;
  readonly maxChatBytes: () => number;
  snapshot(): chat.Chat;
  logf(line: string): void;
  notify(): void;
  wrote(n: number): void;
  journalFailed(err: Error): void;
  markStoringClient(client: string | undefined): void;
  unmarkStoringClient(client: string | undefined): void;
  tookClient(client: string | undefined): void;
}

/** Manages ordered journal writes, streaming live deltas, subscriber fan-out,
 * flushing, and byte-bounded log trimming for a single Chat. */
export class ChatFlow {
  readonly subs = new Set<Subscriber>();
  /** The lowest sequence number still stored; r's seq + 1 when none is. */
  first = 1;
  /** The journal did not take an event of the chat, which fails; cleared
   * once it takes one again. */
  brokenLog = false;

  private flow: (Out | undefined)[] = [];
  private flowHead = 0;
  private liveCount = 0;
  private liveBytes = 0;
  private epoch = 0;
  private made: Mark;
  private trimming = false;
  private readonly pendingWrites = new Set<Promise<boolean>>();
  private readonly host: FlowHost;

  constructor(host: FlowHost, initialMark: Mark) {
    this.host = host;
    this.made = { ...initialMark };
  }

  /** The sequence number of the last event made, stored or on its way:
   * what counts as seen when the host puts what the chat did away. */
  madeSeq(): number {
    return this.made.seq;
  }

  /** Waits for every in-flight journal append of this chat to settle. */
  async flush(): Promise<void> {
    while (this.pendingWrites.size > 0) await Promise.all([...this.pendingWrites]);
  }

  /** Resets sequence tracking after a rewind journal truncation. */
  resetAfterTruncate(mark: Mark, first: number): void {
    this.first = first;
    this.made = { ...mark };
  }

  /** Stores an event, numbered, and hands it to the attached connections
   * once the journal took it; one that fell too far behind is disconnected.
   * An event the journal does not take is told to nobody, nor is anything
   * made after it, and fails the chat (journalFailed). The agent's standard
   * error of an event's error (and of an info's chat's) goes to the
   * connections attached then, never into the journal. */
  emit(ev: chat.Event): Emitted {
    return this.emitBatch([ev]);
  }

  /** Stores a contiguous batch of events in one journal transaction, handing
   * them to attached connections once committed; a refused batch rolls back
   * atomically via refused(firstOut, err). */
  emitBatch(evs: readonly chat.Event[]): Emitted {
    const h = this.host;
    if (evs.length === 0 || h.lifecycle.deleted || h.lifecycle.stopped) return NOT;
    const t = now();
    const firstPrev = this.made.seq;
    let mark: Mark = this.made;
    const toStore: Stored[] = [];
    const outs: Out[] = [];
    const clients: string[] = [];
    let totalBytes = 0;
    let allAsIs = true;

    for (const ev of evs) {
      const seq = mark.seq + 1;
      const e: chat.Event = { ...ev, seq };
      delete e.live;
      if (!e.at) e.at = timeOf(t);
      if (e.error) e.error = capStderr(e.error);
      if (e.t === chat.EventType.Info) {
        const c = h.snapshot();
        c.seq = seq;
        c.updated = timeOf(t);
        if (c.error) c.error = capStderr(c.error);
        e.chat = c;
      }
      const f = fit(chat.redactedEvent(e));
      if (!f) {
        h.logf(`an event ${e.t} that is no JSON was left out`);
        allAsIs = false;
        continue;
      }
      const st = f.ev;
      if (st.t !== e.t) allAsIs = false;
      mark = {
        seq,
        historyAfter: st.item && !st.parent ? st.item : mark.historyAfter,
        turnEnd:
          st.t === chat.EventType.Turn && (st.state === chat.TurnState.End || st.state === chat.TurnState.Error) ? seq : mark.turnEnd,
      };
      let out = f.line;
      if (st.t === e.t && hasStderr(e)) {
        const l = lineOf(e);
        if (l !== null && Buffer.byteLength(l) <= chat.MAX_LINE) out = l;
      }
      outs.push({ line: out + '\n', seq, done: false, epoch: this.epoch });
      toStore.push({ seq, t: st.t, item: st.item ?? '', at: msOf(st.at) || t, line: f.line });
      totalBytes += Buffer.byteLength(f.line);
      const client = st.t === chat.EventType.User || st.t === chat.EventType.Queued ? st.clientId : undefined;
      if (client) clients.push(client);
    }

    if (toStore.length === 0) return NOT;
    if (h.journal.backlog > MAX_BACKLOG) {
      h.journalFailed(new Error('the journal does not keep up'));
      return NOT;
    }

    this.made = mark;
    for (const o of outs) this.flow.push(o);
    // A prompt whose event is on its way is one the host took: its answer
    // may reach the page before the journal took the event.
    for (const c of clients) h.markStoringClient(c);
    const firstOut = outs[0]!;
    const stored = h.journal
      .appendEvents(h.id, firstPrev, toStore, {
        updated: t,
        turnEnd: mark.turnEnd,
        historyAfter: mark.historyAfter,
        fresh: h.row.fresh,
      })
      .then(
        () => {
          this.storedBatch(outs, mark, t, totalBytes, clients);
          return true;
        },
        (err: Error) => {
          this.refused(firstOut, err);
          return false;
        },
      )
      .finally(() => {
        for (const c of clients) h.unmarkStoringClient(c);
        this.pendingWrites.delete(stored);
      });
    this.pendingWrites.add(stored);
    return { asIs: allAsIs, stored };
  }

  /** The journal took the batch of outs. */
  private storedBatch(outs: readonly Out[], mark: Mark, at: number, n: number, clients: readonly string[]): void {
    const h = this.host;
    for (const o of outs) o.done = true;
    const turnEnd = h.row.turnEnd;
    h.row.chat.seq = mark.seq;
    h.row.chat.updated = timeOf(at);
    h.row.historyAfter = mark.historyAfter;
    h.row.turnEnd = mark.turnEnd;
    h.row.bytes += n;
    this.brokenLog = false;
    for (const c of clients) h.tookClient(c);
    this.pump();
    if (h.row.turnEnd !== turnEnd) h.notify();
    h.wrote(n);
    const max = h.maxChatBytes();
    if (h.row.bytes > max) void this.trim(max - Math.floor(max / 8));
  }

  /** The journal refused the event of o: nothing made after it reaches a
   * connection, the chat goes on from its last stored event, and fails. */
  private refused(o: Out, err: Error): void {
    if (o.epoch !== this.epoch) return;
    const h = this.host;
    this.epoch++;
    const i = this.flow.indexOf(o, this.flowHead);
    if (i >= 0) {
      for (const entry of this.flow.splice(i)) if (entry) this.takeLive(entry);
    }
    this.made = { seq: h.row.chat.seq, historyAfter: h.row.historyAfter, turnEnd: h.row.turnEnd };
    h.logf(`store event ${o.seq}: ${err.message}`);
    h.journalFailed(err);
  }

  /** Hands what is ready of the chat's way to its connections: up to the
   * first stored event the journal has not taken yet. */
  private pump(): void {
    while (this.flowHead < this.flow.length) {
      const o = this.flow[this.flowHead]!;
      if (!o.done) break;
      this.flow[this.flowHead++] = undefined;
      this.takeLive(o);
      this.fanOut(o.line, o.control);
    }
    if (this.flowHead === this.flow.length) {
      this.flow = [];
      this.flowHead = 0;
    } else if (this.flowHead >= 1024 && this.flowHead * 2 >= this.flow.length) {
      this.flow = this.flow.slice(this.flowHead);
      this.flowHead = 0;
    }
  }

  private takeLive(o: Out): void {
    if (o.liveBytes === undefined) return;
    this.liveCount--;
    this.liveBytes -= o.liveBytes;
  }

  /** Hands a streaming increment to the attached connections. */
  live(ev: chat.Event): void {
    if (this.host.lifecycle.deleted || this.subs.size === 0 || this.liveCount >= MAX_LIVE_EVENTS) return;
    const e: chat.Event = { ...ev, live: true };
    delete e.seq;
    let l: string;
    try {
      l = chat.line(e);
    } catch {
      return;
    }
    const n = Buffer.byteLength(l);
    if (n > chat.MAX_LINE + 1) return;
    if (this.flowHead === this.flow.length) {
      this.fanOut(l);
      return;
    }
    if (this.liveBytes + n > MAX_LIVE_BYTES) return;
    this.liveCount++;
    this.liveBytes += n;
    this.flow.push({ line: l, done: true, epoch: this.epoch, liveBytes: n });
    this.pump();
  }

  /** Broadcasts a control line (such as EventType.Reset) in order behind any
   * pending journal writes, delivered even to paused subscribers. */
  pushControl(line: string): void {
    if (this.flowHead === this.flow.length) {
      this.fanOut(line, true);
    } else {
      this.flow.push({ line, done: true, epoch: this.epoch, control: true });
      this.pump();
    }
  }

  private fanOut(line: string, control = false): void {
    for (const s of this.subs) {
      if (!s.push(line, control)) {
        this.host.logf('a connection fell behind and was closed');
        this.subs.delete(s);
      }
    }
  }

  /** Attaches a connection: its head is the answer, then the stored events
   * after from (or within optional window `win`), then every event from now on
   * (paused when browsing an earlier `around` window with newer stored events).
   * False for a chat that is no more. */
  subscribe(s: Subscriber, from: number, win?: { fromSeq: number; toSeq: number; hasLater: boolean; queued?: chat.Event[] }): boolean {
    const h = this.host;
    if (h.lifecycle.deleted) return false;
    let replayAfter = from;
    let replayUpTo = h.row.chat.seq;
    let replayFrom: number | undefined;
    let replayTo: number | undefined;
    let hasLater = false;
    if (win) {
      replayAfter = Math.max(0, win.fromSeq - 1);
      replayUpTo = win.hasLater ? win.toSeq : h.row.chat.seq;
      replayFrom = win.fromSeq;
      replayTo = replayUpTo;
      hasLater = win.hasLater && replayUpTo < h.row.chat.seq;
      s.paused = hasLater;
    }
    let head: string;
    try {
      head = chat.line({
        ok: true,
        chat: h.snapshot(),
        first: this.first,
        ...(replayFrom ? { replayFrom } : {}),
        ...(replayTo ? { replayTo } : {}),
        ...(hasLater ? { hasLater: true } : {}),
        ...(win?.queued?.length ? { queued: win.queued } : {}),
      });
    } catch {
      return false;
    }
    s.head = [head];
    if (replayAfter < replayUpTo) s.replay = { chat: h.id, after: replayAfter, upTo: replayUpTo };
    this.subs.add(s);
    return true;
  }

  unsubscribe(s: Subscriber): void {
    this.subs.delete(s);
  }

  /** Drops the chat's oldest events until they take at most keep bytes. */
  async trim(keep: number): Promise<void> {
    if (this.trimming) return;
    this.trimming = true;
    const h = this.host;
    try {
      while (h.row.bytes > keep && !h.lifecycle.deleted) {
        const { deleted, done } = await h.journal.trimStep(h.id, h.row.bytes - keep);
        h.row.bytes = Math.max(h.row.bytes - deleted, 0);
        if (done) break;
      }
      if (h.lifecycle.deleted) return;
      const first = await h.journal.first(h.id);
      this.first = first === 0 ? h.row.chat.seq + 1 : first;
    } catch (e) {
      h.logf(`trim: ${(e as Error).message}`);
    } finally {
      this.trimming = false;
    }
  }
}
