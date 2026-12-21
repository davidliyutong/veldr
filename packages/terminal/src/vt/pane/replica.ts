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

type Phase =
  | { kind: 'waiting' }
  | { kind: 'catchingUp' | 'live'; seq: bigint }
  | { kind: 'screen'; image: Checkpoint }
  | { kind: 'history'; image: Checkpoint; decoder: SnapshotDecoder };

export interface ReplicaHost {
  current(): Terminal;
  /** Preserve the old view until READY. */
  begin(): void;
  install(decoder: SnapshotDecoder, prefix: Uint8Array): void;
  /** The complete history (or every missed delta) is now present. */
  complete(restored: boolean): void;
}

/** The checkpoint decoder borrows the terminal from READY through FINISH.
 * Every transition releases that borrow before the pane replaces the handle. */
export class TerminalReplica {
  private phase: Phase;

  constructor(
    private readonly vt: Vt,
    private readonly epoch: string,
    private readonly host: ReplicaHost,
    resume?: TerminalCursor,
  ) {
    this.phase = resume?.epoch === epoch ? { kind: 'catchingUp', seq: BigInt(resume.seq) } : { kind: 'waiting' };
  }

  get cursor(): TerminalCursor | undefined {
    return this.phase.kind === 'live' ? { epoch: this.epoch, seq: String(this.phase.seq) } : undefined;
  }

  get ready() {
    return this.phase.kind === 'live' || this.loadingHistory;
  }

  get loadingHistory() {
    return this.phase.kind === 'history';
  }

  private checkpoint(data: Uint8Array) {
    let phase = this.phase;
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
    phase.decoder.finish(image.bytes);
    phase.decoder.dispose();
    this.phase = { kind: 'live', seq: image.seq };
    this.host.complete(true);
  }

  accept(kind: SyncKind, data: Uint8Array) {
    if (kind === FrameKind.Snapshot) return this.checkpoint(data);
    const phase = this.phase;
    if (!('seq' in phase)) throw new Error('terminal: missing checkpoint');
    const view = new DataView(data.buffer, data.byteOffset, data.length);
    const seq = view.getBigUint64(0);
    if (kind === FrameKind.Synced) {
      if (phase.kind !== 'catchingUp' || data.length !== CURSOR_BYTES || phase.seq !== seq) throw new Error('terminal: incomplete replay');
      this.phase = { kind: 'live', seq };
      this.host.complete(false);
      return;
    }
    const term = this.host.current();
    if (kind === FrameKind.Grid) {
      const cols = view.getUint16(8),
        rows = view.getUint16(10);
      if (!validGrid(cols, rows) || data.length !== GRID_BYTES || seq !== phase.seq + 1n) throw new Error('terminal: grid gap');
      term.resize(cols, rows);
    } else {
      const bytes = data.subarray(CURSOR_BYTES);
      if (!bytes.length || seq !== phase.seq + BigInt(bytes.length)) throw new Error('terminal: output gap');
      term.write(bytes);
    }
    phase.seq = seq;
  }

  dispose() {
    if (this.phase.kind === 'history') this.phase.decoder.dispose();
    this.phase = { kind: 'waiting' };
  }
}
