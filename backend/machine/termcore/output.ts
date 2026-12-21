// A terminal has one bounded suffix of ordered mutations. Every viewer
// holds just a cursor. A missing predecessor always requires a checkpoint.
import { randomUUID } from 'node:crypto';
import {
  CURSOR_BYTES,
  SNAPSHOT_HEADER,
  FrameKind,
  deltaPayload,
  snapshotPayload,
  isTerminalCursor,
  type TerminalSync,
} from '../../../packages/hub-contract/src/terminal.ts';
import type { Exit } from '#shared/proto/hc/types.ts';
import { Kind, WINDOW, encodeFrame } from '#shared/proto/hc/wire.ts';
import type { VtTracker } from './vt.ts';

const MAX_DATA_CHUNK = 64 << 10;
const STREAM_EXIT_DRAIN_MS = 5000;
const MAX_ITEMS = 4096;
const MAX_BYTES = 4 << 20;

type Change = { seq: bigint } & ({ data: Uint8Array } | { cols: number; rows: number });

export class OutputWindow {
  readonly epoch = randomUUID();
  private readonly items: Change[] = [];
  private base = 0n;
  private tail = 0n;

  get end() {
    return this.tail;
  }

  /** Replacing the replica invalidates all earlier cursors. Consume one
   * position even if the replacement has identical dimensions and text. */
  invalidate() {
    this.items.length = 0;
    this.base = ++this.tail;
  }

  resize(vt: VtTracker, cols: number, rows: number) {
    // The server can pull older rows back onto the primary screen. Those
    // rows may not be in a phone's partial scrollback.
    if (vt.resize(cols, rows)) return this.invalidate();
    this.push({ seq: ++this.tail, cols, rows });
  }

  append(data: Uint8Array) {
    if (!data.length) return;
    this.tail += BigInt(data.length);
    this.push({ seq: this.tail, data });
  }

  private push(change: Change) {
    this.items.push(change);
    while (this.items.length > MAX_ITEMS || this.tail - this.base > MAX_BYTES) this.base = this.items.shift()!.seq;
  }

  contains(seq: bigint) {
    return seq >= this.base && seq <= this.tail;
  }

  /** A credit boundary can lie inside a PTY write. */
  after(seq: bigint): Change {
    let lo = 0,
      hi = this.items.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.items[mid]!.seq <= seq) lo = mid + 1;
      else hi = mid;
    }
    return this.items[lo]!;
  }
}

type Delivery =
  | { kind: 'refresh' }
  | { kind: 'sending'; seq: bigint; offset: number; image: { bytes: Uint8Array; ready: number } }
  | { kind: 'replaying'; seq: bigint; until: bigint }
  | { kind: 'live'; seq: bigint };

interface StreamOptions {
  channel: number;
  terminalAddr: string;
  observe: boolean;
  resizeNotifications: boolean;
  output: OutputWindow;
  vt: VtTracker;
  history: number;
  sync?: TerminalSync;
  resumed?: boolean;
  writeFrame(buf: Buffer): void;
  onDetach(): void;
}

export class CreditStream {
  readonly channel: number;
  readonly terminalAddr: string;
  readonly observe: boolean;
  focused = false;

  private readonly opts: StreamOptions;
  private state: Delivery;
  private credit = WINDOW;
  private pendingExit: Exit | null = null;
  private exitTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(opts: StreamOptions) {
    this.opts = opts;
    this.channel = opts.channel;
    this.terminalAddr = opts.terminalAddr;
    this.observe = opts.observe;
    const { sync, output } = opts;
    if (isTerminalCursor(sync) && sync.epoch === output.epoch && output.contains(BigInt(sync.seq))) {
      this.state = { kind: 'replaying', seq: BigInt(sync.seq), until: output.end };
    } else if (!sync && opts.resumed) this.state = { kind: 'live', seq: output.end };
    else this.state = { kind: 'refresh' };
  }

  addCredit(n: number): void {
    if (this.closed || n <= 0) return;
    this.credit = Math.min(this.credit + n, WINDOW);
    this.flush();
  }

  private send(kind: number, payload: Uint8Array) {
    if (kind !== Kind.Resize) this.credit -= payload.length;
    this.opts.writeFrame(encodeFrame(this.channel, kind, payload));
  }

  private resize(cols: number, rows: number) {
    if (!this.opts.resizeNotifications) return;
    const payload = Buffer.allocUnsafe(4);
    payload.writeUInt16LE(cols);
    payload.writeUInt16LE(rows, 2);
    this.send(Kind.Resize, payload);
  }

  finishWithExit(exit: Exit): void {
    if (this.closed) return;
    this.pendingExit = exit;
    this.flush();
    if (!this.closed && this.exitTimer === undefined) {
      this.exitTimer = setTimeout(() => this.disconnect(exit), STREAM_EXIT_DRAIN_MS);
      this.exitTimer.unref?.();
    }
  }

  flush(): void {
    const { output, vt, sync } = this.opts;
    while (!this.closed) {
      const state = this.state;
      if (state.kind === 'live' && state.seq === output.end) {
        if (this.pendingExit) this.disconnect(this.pendingExit);
        return;
      }
      // A parked viewer owes all its credit. Never serialize or queue
      // checkpoints for it while it is away.
      const room = Math.min(this.credit, MAX_DATA_CHUNK);
      if (room <= (sync ? SNAPSHOT_HEADER : 0)) return;
      if (state.kind === 'refresh') {
        try {
          if (!sync) this.resize(vt.cols, vt.rows);
          this.state = {
            kind: 'sending',
            seq: output.end,
            offset: 0,
            image: sync ? vt.snapshot(this.opts.history) : { bytes: vt.paint(this.opts.history), ready: 0 },
          };
        } catch {
          // Do not send bytes that cannot be resumed as a valid terminal.
          this.disconnect({ reason: 'resync', exit_code: null, signal: null });
          return;
        }
        continue;
      }
      if (state.kind === 'sending') {
        const { seq, image, offset } = state;
        const n = Math.min(room - (sync ? SNAPSHOT_HEADER : 0), image.bytes.length - offset);
        if (sync) this.send(FrameKind.Snapshot, snapshotPayload(seq, image, offset, n));
        else this.send(Kind.Data, image.bytes.subarray(offset, offset + n));
        state.offset += n;
        if (state.offset === image.bytes.length) this.state = { kind: 'live', seq };
        continue;
      }
      if (!output.contains(state.seq)) {
        this.state = { kind: 'refresh' };
        continue;
      }
      if (state.kind === 'replaying' && state.seq === state.until) {
        this.send(FrameKind.Synced, deltaPayload(state.seq));
        this.state = { kind: 'live', seq: state.seq };
        continue;
      }
      const change = output.after(state.seq);
      if ('data' in change) {
        const start = change.data.length - Number(change.seq - state.seq);
        const data = change.data.subarray(start, start + room - (sync ? CURSOR_BYTES : 0));
        state.seq += BigInt(data.length);
        if (sync) this.send(FrameKind.Output, deltaPayload(state.seq, data));
        else this.send(Kind.Data, data);
      } else {
        state.seq = change.seq;
        if (sync) this.send(FrameKind.Grid, deltaPayload(change.seq, change));
        else this.resize(change.cols, change.rows);
      }
    }
  }

  /** An empty close detaches a viewer without claiming the program exited. */
  disconnect(exit?: Exit): void {
    if (this.closed) return;
    this.opts.writeFrame(encodeFrame(this.channel, Kind.Close, exit && Buffer.from(JSON.stringify(exit), 'utf8')));
    this.close();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.exitTimer !== undefined) clearTimeout(this.exitTimer);
    this.state = { kind: 'refresh' };
    this.opts.onDetach();
  }
}
