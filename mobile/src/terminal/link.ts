// The terminal view's stream (packages/terminal/src/vt/pane.ts TermLink) over the phone's
// operation set: an attach is `terminal.subscribe`, the output comes as the
// operations' events (`terminal.attached`, then `terminal.output`), what was
// drawn is acknowledged with `terminal.ack`, the emulator's own answers to the
// program go as `terminal.answer`, and what the user types as
// `terminal.input`, whose outcome, when the session ends before the Hub
// answers it, is unknown: it is kept among the actions of unknown outcome and
// never sent again by itself (ops/client.ts).
//
// A session that ends ends every stream as `disconnected`, as the Hub's
// channel would; the view attaches again when one is back, or when the
// machine's terminal core is ready again (onConnection).
import type { AttachOptions, StreamHandler } from '@workspace/terminal/connection';
import { TermError, isSyncKind, type Display } from '@workspace/terminal/protocol';
import type { TermLink } from '@workspace/terminal/vt/pane';
import { terminalPayload, type MobileOpsClient, type MobileWireEvent } from '../ops/index.ts';

/** What one write carries at most: a large paste goes in parts, each of
 * which the terminal queue takes (ops/client.ts). */
export const INPUT_CHUNK = 16 * 1024;

interface Bound {
  readonly m: string;
  readonly terminal: string;
  readonly handler: StreamHandler;
}

const key = (m: string, terminal: string) => `${m}\u0000${terminal}`;

/** Runs an operation whose answer nothing waits for; a full queue drops it
 * (what a view sends again, an ack or an answer, comes with the next). */
function quietly(run: () => { readonly promise: Promise<unknown> }): void {
  try {
    void run().promise.catch(() => {});
  } catch {
    // a full queue
  }
}

export class PhoneTermLink implements TermLink {
  private readonly ops: MobileOpsClient;
  private lifetime = Symbol();
  private readonly streams = new Map<number, Bound>();
  /** Views whose attach has not been answered, by terminal. */
  private readonly pending = new Map<string, Bound>();
  private readonly connectionFns = new Map<string, Set<(up: boolean) => void>>();
  private readonly off: Array<() => void> = [];
  /** Told when typing fails: the Hub refused it, or the queue is full. */
  onInputError?: (err: unknown) => void;

  constructor(ops: MobileOpsClient) {
    this.ops = ops;
    this.off.push(ops.onEvents((ev) => this.event(ev)));
    this.off.push(
      ops.onConnection((up) => {
        if (!up) this.lost();
        for (const fns of this.connectionFns.values()) for (const fn of [...fns]) fn(up);
      }),
    );
  }

  get connected(): boolean {
    return this.ops.connected;
  }

  /** Returns the active stream id for (m, terminal), if currently attached. */
  activeStream(m: string, terminal: string): number | undefined {
    for (const [s, b] of this.streams) {
      if (b.m === m && b.terminal === terminal) return s;
    }
    return undefined;
  }

  /** Calls fn when the session comes (true) or goes (false), and when
   * machine m's terminal core is ready again; returns the stop. */
  onConnection(m: string, fn: (up: boolean) => void): () => void {
    let fns = this.connectionFns.get(m);
    if (!fns) this.connectionFns.set(m, (fns = new Set()));
    fns.add(fn);
    return () => void fns.delete(fn);
  }

  attach(o: AttachOptions, handler: StreamHandler): Promise<number> {
    const lifetime = this.lifetime;
    const k = key(o.machine, o.terminal);
    const bound: Bound = { m: o.machine, terminal: o.terminal, handler };
    this.pending.set(k, bound);
    let reply;
    try {
      reply = this.ops.call('terminal.subscribe', {
        machineId: o.machine,
        terminal: o.terminal,
        cols: o.cols,
        rows: o.rows,
        history: o.history ?? 0,
        ...(o.sync ? { sync: o.sync } : {}),
        ...(o.display ? { display: o.display } : {}),
      }).promise;
    } catch (err) {
      this.pending.delete(k);
      return Promise.reject(new TermError('busy', err instanceof Error ? err.message : String(err)));
    }
    return reply.then(
      (r) => {
        if (this.pending.get(k) === bound) this.pending.delete(k);
        if (lifetime !== this.lifetime) throw new TermError('disconnected');
        if (!r.ok) throw new TermError(r.error ?? 'unavailable');
        const s = (r.result as { stream?: unknown } | undefined)?.stream;
        if (typeof s !== 'number') throw new TermError('protocol');
        // Bound when the answer came (terminal.attached), unless it was not told.
        const owner = this.streams.get(s);
        if (owner && owner !== bound) throw new TermError('disconnected');
        if (!owner) this.streams.set(s, bound);
        return s;
      },
      (err: unknown) => {
        if (this.pending.get(k) === bound) this.pending.delete(k);
        throw err instanceof Error ? err : new Error(String(err));
      },
    );
  }

  write(stream: number, data: Uint8Array, automatic = false): void {
    const b = this.streams.get(stream);
    if (!b || !data.length) return;
    if (!this.ops.connected) {
      if (!automatic) this.onInputError?.('not_connected');
      return;
    }
    if (automatic) {
      return quietly(() => this.ops.call('terminal.answer', { machineId: b.m, terminal: b.terminal, s: stream, ...terminalPayload(data) }));
    }
    for (let i = 0; i < data.length; i += INPUT_CHUNK) {
      const part = data.length > INPUT_CHUNK ? data.slice(i, i + INPUT_CHUNK) : data;
      try {
        void this.ops
          .call('terminal.input', { machineId: b.m, terminal: b.terminal, s: stream, ...terminalPayload(part) })
          .promise.then((r) => {
            if (!r.ok) this.onInputError?.(r.error);
          })
          // Unknown outcome: kept for the user to decide (ops/client.ts).
          .catch(() => {});
      } catch (err) {
        this.onInputError?.(err);
        return;
      }
    }
  }

  ack(stream: number, count: number): void {
    const b = this.streams.get(stream);
    if (b && count > 0) quietly(() => this.ops.call('terminal.ack', { machineId: b.m, terminal: b.terminal, s: stream, n: count }));
  }

  facts(stream: number, display: Display): void {
    const b = this.streams.get(stream);
    if (b) quietly(() => this.ops.call('terminal.facts', { machineId: b.m, terminal: b.terminal, s: stream, display }));
  }

  resize(stream: number, cols: number, rows: number): void {
    const b = this.streams.get(stream);
    if (b) quietly(() => this.ops.call('terminal.resize', { machineId: b.m, terminal: b.terminal, s: stream, cols, rows }));
  }

  /** The phone's page shown is its focus: the attach tells the Hub so, and
   * the detach that it is gone (ops/hubChannels.ts). */
  focus(): void {}

  detach(stream: number): void {
    const b = this.streams.get(stream);
    if (!b) return;
    this.streams.delete(stream);
    quietly(() => this.ops.call('terminal.unsubscribe', { machineId: b.m, terminal: b.terminal, s: stream }));
  }

  /** Stops listening; the streams' views are disposed of by their owner. */
  dispose(): void {
    this.lifetime = Symbol();
    for (const off of this.off.splice(0)) off();
    this.streams.clear();
    this.pending.clear();
    this.connectionFns.clear();
  }

  private event(ev: MobileWireEvent): void {
    const d = ev.data;
    switch (ev.event) {
      case 'terminal.attached': {
        if (typeof d.s !== 'number' || typeof d.machineId !== 'string' || typeof d.terminal !== 'string') return;
        const k = key(d.machineId, d.terminal);
        const bound = this.pending.get(k);
        if (!bound) return;
        this.pending.delete(k);
        this.streams.set(d.s, bound);
        if (typeof d.epoch === 'string') bound.handler.synchronized?.(d.epoch);
        return;
      }
      case 'terminal.output':
        if (typeof d.s === 'number' && ArrayBuffer.isView(d.data)) {
          const handler = this.streams.get(d.s)?.handler;
          if (typeof d.kind === 'number' && isSyncKind(d.kind)) handler?.output(d.data as Uint8Array, d.kind);
          else handler?.output(d.data as Uint8Array);
        }
        return;
      case 'terminal.resize':
        if (typeof d.s === 'number' && typeof d.cols === 'number' && typeof d.rows === 'number')
          this.streams.get(d.s)?.handler.resized?.(d.cols, d.rows);
        return;
      case 'terminal.update': {
        const msg = d.msg as { t?: unknown; state?: unknown } | undefined;
        if (msg?.t !== 'backend' || msg.state !== 'ready' || typeof d.machineId !== 'string') return;
        for (const fn of [...(this.connectionFns.get(d.machineId) ?? [])]) fn(true);
        return;
      }
      case 'session.notice': {
        if (d.kind !== 'terminal.closed' || typeof d.s !== 'number') return;
        const b = this.streams.get(d.s);
        if (!b) return;
        this.streams.delete(d.s);
        // The Hub ended the whole channel: as a machine that went away.
        const reason = d.reason === 'channel_closed' || typeof d.reason !== 'string' ? 'disconnected' : d.reason;
        b.handler.closed(reason, typeof d.exitCode === 'number' ? d.exitCode : undefined);
        return;
      }
      default:
        return;
    }
  }

  /** The session ended: every stream with it. */
  private lost(): void {
    this.lifetime = Symbol();
    const ended = [...this.streams.values()];
    this.streams.clear();
    this.pending.clear();
    for (const b of ended) b.handler.closed('disconnected');
  }
}
