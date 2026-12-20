// @state gui-delivery | Channel and window | backpressure or channel close | resume from a current frame | drop replaceable frames or close a stalled channel | Native display stream
// What waits to be sent to one browser window: a few messages beyond what
// its channel holds unsent, handed on in order while the channel takes
// them. A frame (binary) that does not fit is refused (the router then
// skips frames); an event (text: a window, a stream's start, a role) is
// never refused, only bounded: a window that leaves maxEvents waiting, or
// whose channel takes nothing for writeMs, is closed.
import { CloseCode, type Channel, type Message } from '../../../backend/plugin-api/channels.ts';

export interface OutboxOptions {
  /** Frames kept beyond what the channel holds, and events beyond them. */
  maxMessages: number;
  maxEvents: number;
  /** Bytes the channel may hold unsent before messages wait here. */
  maxBuffered: number;
  /** How long the channel may take nothing before it is closed. */
  writeMs: number;
  now: () => number;
}

export class Outbox {
  private readonly ch: Channel;
  private readonly o: OutboxOptions;
  private queue: Message[] = [];
  /** Frames in queue. */
  private frames = 0;
  private poll: ReturnType<typeof setInterval> | undefined;
  private blockedSince = 0;
  private closed = false;

  constructor(ch: Channel, o: OutboxOptions) {
    this.ch = ch;
    this.o = o;
  }

  /** Queues a message without blocking; false when a frame does not fit
   * (or the window was closed). */
  push(m: Message): boolean {
    if (this.closed) return false;
    const frame = typeof m !== 'string';
    if (frame && this.frames >= this.o.maxMessages) return false;
    if (!frame && this.queue.length - this.frames >= this.o.maxEvents) {
      this.close();
      this.ch.close(CloseCode.Normal, 'too slow');
      return false;
    }
    this.queue.push(m);
    if (frame) this.frames++;
    this.flush();
    return true;
  }

  /** Hands what waits to the channel while it takes it. */
  flush(): void {
    if (this.closed) return;
    while (this.queue.length) {
      if (this.ch.buffered >= this.o.maxBuffered) return this.blocked();
      const m = this.queue.shift()!;
      if (typeof m !== 'string') this.frames--;
      this.ch.send(m);
      this.blockedSince = 0;
    }
    this.unblocked();
  }

  /** The channel holds as much as it may: look again until it takes more,
   * or close a channel that took nothing for writeMs. */
  private blocked(): void {
    if (!this.blockedSince) this.blockedSince = this.o.now();
    if (this.poll) return;
    const every = Math.max(1, Math.min(100, this.o.writeMs / 4));
    this.poll = setInterval(() => {
      if (this.o.now() - this.blockedSince > this.o.writeMs) {
        this.close();
        this.ch.close(CloseCode.Normal, 'too slow');
      } else this.flush();
    }, every);
  }

  private unblocked(): void {
    this.blockedSince = 0;
    clearInterval(this.poll);
    this.poll = undefined;
  }

  /** Drops what waits and sends nothing more. */
  close(): void {
    this.closed = true;
    this.queue = [];
    this.frames = 0;
    this.unblocked();
  }
}
