// The attach stream to a machine's window manager (action attach): after
// the agent's reply both sides exchange GUI messages, the agent's events
// and frames one way, the hub's commands the other. Commands are queued
// and written one at a time, none dropped: acknowledgements of a window
// replace a waiting one (the highest counts), and pointer motion replaces
// motion of the same window at the end of the queue. An agent that does
// not take maxCommands has its stream reset: the hub attaches again.
import { EOFError } from '../../../backend/shared/lib/streamio.ts';
import { GUIMessage, readGUI, writeGUI, type GUICommand } from '../../../backend/shared/proto/agentproto/index.ts';
import { closeStream, type AgentStream } from '../../../backend/kernel/machines/transport/session.ts';
import { marshalCommand } from './wire.ts';

export class AttachStream {
  private readonly conn: AgentStream;
  private readonly maxCommands: number;
  private readonly detachMs: number;
  private queue: GUICommand[] = [];
  private writing = false;
  private ended = false;

  constructor(conn: AgentStream, o: { maxCommands: number; detachMs: number }) {
    this.conn = conn;
    this.maxCommands = o.maxCommands;
    this.detachMs = o.detachMs;
  }

  /** Queues a command; after the end it is dropped. */
  send(c: GUICommand): void {
    if (this.ended) return;
    if (c.cmd === 'ack') {
      const q = this.queue.find((x) => x.cmd === 'ack' && x.id === c.id);
      if (q) {
        q.seq = Math.max(q.seq ?? 0, c.seq ?? 0);
        return;
      }
    } else if (c.cmd === 'pointer') {
      const last = this.queue.at(-1);
      if (last?.cmd === 'pointer' && last.id === c.id) {
        this.queue[this.queue.length - 1] = c;
        return;
      }
    }
    if (this.queue.length >= this.maxCommands) {
      // The agent takes nothing: attaching again starts over.
      this.destroy();
      return;
    }
    this.queue.push(c);
    void this.pump();
  }

  private async pump(): Promise<void> {
    if (this.writing) return;
    this.writing = true;
    try {
      while (this.queue.length && !this.ended)
        await writeGUI(this.conn.stream, GUIMessage.JSON, Buffer.from(marshalCommand(this.queue.shift()!)));
    } catch {
      // The stream broke: reading ends too.
      this.destroy();
    } finally {
      this.writing = false;
    }
  }

  /** Reads the agent's messages until the stream ends, and returns why it
   * ended. */
  async read(on: (kind: number, payload: Buffer) => void): Promise<Error> {
    for (;;) {
      let msg: { kind: number; payload: Buffer };
      try {
        msg = await readGUI(this.conn.reader);
      } catch (e) {
        this.ended = true;
        this.queue = [];
        this.conn.reader.release();
        closeStream(this.conn.stream);
        return e instanceof EOFError ? new Error('EOF') : e instanceof Error ? e : new Error(String(e));
      }
      on(msg.kind, msg.payload);
    }
  }

  /** Ends the stream: the agent sees its end and leaves; one that does not
   * within detachMs is reset. */
  close(): void {
    if (this.ended) return;
    this.ended = true;
    this.queue = [];
    const st = this.conn.stream;
    const timer = setTimeout(() => st.destroy(), this.detachMs);
    st.once('close', () => clearTimeout(timer));
    st.end();
  }

  /** Resets the stream at once. */
  destroy(): void {
    this.ended = true;
    this.queue = [];
    this.conn.stream.destroy();
  }
}
