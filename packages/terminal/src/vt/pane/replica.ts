import {
  Checkpoint,
  CURSOR_BYTES,
  GRID_BYTES,
  FrameKind,
  validGrid,
  type SyncKind,
  type TerminalCursor,
} from '@workspace/hub-contract/terminal';
import { SnapshotDecoder } from '../snapshot';
import type { Vt } from '../runtime';
import type { Terminal } from '../terminal';

/** Per-frame CPU budget for time-sliced history decoding once READY is mounted. */
export const HISTORY_SLICE_BUDGET_MS = 4;

/** Maximum buffered live Output bytes while time-sliced history decoding is active
 * before flushing remaining history synchronously to bound memory. */
const PENDING_OUTPUT_FLUSH_BYTES = 64 * 1024;

type Phase =
  | { kind: 'waiting' }
  | { kind: 'catchingUp' | 'live'; seq: bigint }
  | { kind: 'screen'; image: Checkpoint }
  | { kind: 'history'; image: Checkpoint; decoder: SnapshotDecoder }
  | {
      kind: 'decoding';
      image: Checkpoint;
      decoder: SnapshotDecoder;
      seq: bigint;
      pendingOutput: Array<{ seq: bigint; bytes: Uint8Array }>;
      pendingSeq: bigint;
      pendingBytes: number;
      raf?: number;
    };

export interface ReplicaHost {
  current(): Terminal;
  /** Preserve the old view until READY. */
  begin(): void;
  install(decoder: SnapshotDecoder, prefix: Uint8Array): void;
  /** The complete history (or every missed delta) is now present. */
  complete(restored: boolean): void;
  /** Optional notification after an incremental history rAF slice makes progress. */
  onHistoryProgress?(): void;
  /** Optional error hook when an async history rAF slice fails validation. */
  onError?(err: unknown): void;
}

export interface ReplicaOptions {
  /** Time budget per rAF slice when decoding scrollback history (default 4ms). */
  historyBudgetMs?: number;
  /** Optional page step cap per slice (primarily for deterministic testing). */
  historyMaxSteps?: number;
}

/** The checkpoint decoder borrows the terminal from READY through FINISH.
 * Every transition releases that borrow before the pane replaces the handle. */
export class TerminalReplica {
  private phase: Phase;
  private readonly historyBudgetMs: number;
  private readonly historyMaxSteps: number;

  constructor(
    private readonly vt: Vt,
    private readonly epoch: string,
    private readonly host: ReplicaHost,
    resume?: TerminalCursor,
    opts?: ReplicaOptions,
  ) {
    this.phase = resume?.epoch === epoch ? { kind: 'catchingUp', seq: BigInt(resume.seq) } : { kind: 'waiting' };
    this.historyBudgetMs = opts?.historyBudgetMs ?? HISTORY_SLICE_BUDGET_MS;
    this.historyMaxSteps = opts?.historyMaxSteps ?? Infinity;
  }

  get cursor(): TerminalCursor | undefined {
    return this.phase.kind === 'live' ? { epoch: this.epoch, seq: String(this.phase.seq) } : undefined;
  }

  get ready() {
    return this.phase.kind === 'live' || this.loadingHistory;
  }

  get loadingHistory() {
    return this.phase.kind === 'history' || this.phase.kind === 'decoding';
  }

  private finishDecoding(decoding: Extract<Phase, { kind: 'decoding' }>) {
    if (this.phase !== decoding) return;
    decoding.decoder.dispose();
    const pending = decoding.pendingOutput;
    this.phase = { kind: 'live', seq: decoding.seq };
    this.host.complete(true);
    for (let i = 0; i < pending.length; i++) {
      if (this.phase.kind !== 'live') return;
      const chunk = pending[i]!;
      this.host.current().write(chunk.bytes);
      if (this.phase.kind !== 'live') return;
      this.phase.seq = chunk.seq;
    }
  }

  /** Synchronously finishes any in-flight time-sliced history decode so
   * immediate scroll, search, copy, selection, or resize sees complete scrollback. */
  flushHistory(): void {
    const phase = this.phase;
    if (phase.kind !== 'decoding') return;
    if (phase.raf !== undefined) {
      cancelAnimationFrame(phase.raf);
      phase.raf = undefined;
    }
    try {
      phase.decoder.readHistory(Infinity);
      phase.decoder.expectComplete();
    } catch (err) {
      if (this.phase === phase) {
        phase.decoder.dispose();
        this.phase = { kind: 'waiting' };
      }
      throw err;
    }
    this.finishDecoding(phase);
  }

  private advanceHistory(decoding: Extract<Phase, { kind: 'decoding' }>, fromRaf: boolean) {
    let done: boolean;
    try {
      done = decoding.decoder.stepHistory(this.historyBudgetMs, this.historyMaxSteps);
    } catch (err) {
      if (this.phase === decoding) {
        decoding.decoder.dispose();
        this.phase = { kind: 'waiting' };
      }
      if (fromRaf) {
        this.host.onError?.(err);
        return;
      }
      throw err;
    }
    if (this.phase !== decoding) return;
    if (done) {
      this.finishDecoding(decoding);
      return;
    }
    this.host.onHistoryProgress?.();
    if (typeof requestAnimationFrame === 'function') {
      decoding.raf = requestAnimationFrame(() => {
        decoding.raf = undefined;
        if (this.phase === decoding) this.advanceHistory(decoding, true);
      });
    } else {
      // Non-browser environment without rAF: finish remaining pages synchronously.
      this.flushHistory();
    }
  }

  private checkpoint(data: Uint8Array) {
    let phase = this.phase;
    if (phase.kind === 'decoding') {
      // Flush any previous decoding state before accepting a newer checkpoint.
      this.flushHistory();
      phase = this.phase;
    }
    if (!('image' in phase)) {
      const image = new Checkpoint(data, true);
      if (phase.kind === 'live' && image.seq <= phase.seq) throw new Error('terminal: stale checkpoint');
      this.host.begin();
      this.phase = phase = { kind: 'screen', image };
    }
    const { image } = phase;
    const ready = image.append(data);
    if (phase.kind === 'screen') {
      if (!ready) return;
      const decoder = new SnapshotDecoder(this.vt);
      this.phase = phase = { kind: 'history', image, decoder };
      this.host.install(decoder, image.bytes.subarray(0, image.ready));
      if (this.phase !== phase) return; // An install callback may have disposed the pane.
    }
    if (!image.complete) return;
    if (phase.kind !== 'history') return;
    phase.decoder.beginHistory(image.bytes);
    const decoding: Extract<Phase, { kind: 'decoding' }> = {
      kind: 'decoding',
      image,
      decoder: phase.decoder,
      seq: image.seq,
      pendingOutput: [],
      pendingSeq: image.seq,
      pendingBytes: 0,
    };
    this.phase = decoding;
    this.advanceHistory(decoding, false);
  }

  accept(kind: SyncKind, data: Uint8Array) {
    if (kind === FrameKind.Snapshot) return this.checkpoint(data);
    let phase = this.phase;
    if (!('seq' in phase)) throw new Error('terminal: missing checkpoint');
    const view = new DataView(data.buffer, data.byteOffset, data.length);
    const seq = view.getBigUint64(0);
    if (kind === FrameKind.Synced) {
      if (phase.kind !== 'catchingUp' || data.length !== CURSOR_BYTES || phase.seq !== seq) throw new Error('terminal: incomplete replay');
      this.phase = { kind: 'live', seq };
      this.host.complete(false);
      return;
    }
    if (kind === FrameKind.Grid) {
      // Finish history prepend before resizing the terminal grid.
      if (phase.kind === 'decoding') {
        this.flushHistory();
        phase = this.phase;
        if (!('seq' in phase)) throw new Error('terminal: missing checkpoint');
      }
      const cols = view.getUint16(8),
        rows = view.getUint16(10);
      if (!validGrid(cols, rows) || data.length !== GRID_BYTES || seq !== phase.seq + 1n) throw new Error('terminal: grid gap');
      this.host.current().resize(cols, rows);
    } else {
      const bytes = data.subarray(CURSOR_BYTES);
      if (phase.kind === 'decoding') {
        if (!bytes.length || seq !== phase.pendingSeq + BigInt(bytes.length)) throw new Error('terminal: output gap');
        phase.pendingOutput.push({ seq, bytes: bytes.slice() });
        phase.pendingSeq = seq;
        phase.pendingBytes += bytes.length;
        if (phase.pendingBytes >= PENDING_OUTPUT_FLUSH_BYTES) this.flushHistory();
        return;
      }
      if (!bytes.length || seq !== phase.seq + BigInt(bytes.length)) throw new Error('terminal: output gap');
      this.host.current().write(bytes);
    }
    phase.seq = seq;
  }

  dispose() {
    if (this.phase.kind === 'decoding') {
      if (this.phase.raf !== undefined) {
        cancelAnimationFrame(this.phase.raf);
        this.phase.raf = undefined;
      }
      this.phase.decoder.dispose();
    } else if (this.phase.kind === 'history') {
      this.phase.decoder.dispose();
    }
    this.phase = { kind: 'waiting' };
  }
}
