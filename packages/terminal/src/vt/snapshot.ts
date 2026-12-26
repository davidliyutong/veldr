// Both machines and views use the library's decoder. Only Ghostty interprets
// the binary records, including the exact parser continuation and checksums.
import { SNAPSHOT_LIMIT } from '@workspace/hub-contract/terminal';
import { NO_VALUE, SUCCESS, type Vt } from './runtime.ts';

export const CONTINUATION_LIMIT = 1 << 20;

export interface Snapshot {
  bytes: Uint8Array;
  /** Byte position immediately after the validated READY record. */
  ready: number;
}

function check(rc: number) {
  if (rc !== SUCCESS) throw new Error(`libghostty-vt: invalid snapshot (${rc})`);
}

function offset(vt: Vt, decoder: number, out: number): number {
  check(vt.fn('ghostty_snapshot_decoder_get')(decoder, vt.enumValue('GhosttySnapshotDecoderData', 'SOURCE_OFFSET'), out));
  return vt.dv().getUint32(out, true);
}

export function snapshot(vt: Vt, terminal: number, history = Infinity): Snapshot {
  // Ask the library where the active screens end. This decodes just READY,
  // even for a snapshot with many pages of scrollback.
  const bytes = vt.bytesOut((ptr, len) => vt.fn('ghostty_snapshot_encode_alloc')(terminal, 0, ptr, len), SNAPSHOT_LIMIT);
  const decoder = new SnapshotDecoder(vt, history !== Infinity);
  let preview = 0;
  try {
    preview = decoder.ready(bytes, false);
    const ready = decoder.consumed;
    if (history !== Infinity && history < decoder.historyRows) {
      // Mobile asks for only the newest pages. Finish a new, valid snapshot
      // from that prefix without ever trimming the shared terminal.
      decoder.readHistory(history);
      decoder.dispose();
      vt.fn('vt_trim_history')(preview, Math.max(0, history));
      return snapshot(vt, preview);
    }
    return { bytes, ready };
  } finally {
    decoder.dispose();
    if (preview) vt.fn('ghostty_terminal_free')(preview);
  }
}

/** A synchronous GhosttyReader over two deliveries. The caller waits for
 * complete READY or FINISH before asking the decoder to consume that part.
 * The caller owns the returned terminal and must free the decoder first. */
export class SnapshotDecoder {
  private decoder = 0;
  private readonly reader: number;
  private source: Uint8Array = new Uint8Array();
  private at = 0;

  private readonly vt: Vt;

  constructor(vt: Vt, retain = false) {
    this.vt = vt;
    const r = (this.reader = vt.alloc(vt.size('GhosttyReader')));
    vt.dv().setUint32(r + vt.off('GhosttyReader', 'read'), vt.callbackIndex.READ, true);
    vt.dv().setUint32(r + vt.off('GhosttyReader', 'userdata'), r, true);
    vt.readers.set(r, (dst, capacity, out) => {
      const n = Math.min(capacity, this.source.length - this.at);
      vt.u8().set(this.source.subarray(this.at, this.at + n), dst);
      this.at += n;
      vt.dv().setUint32(out, n, true);
      return 1;
    });
    try {
      this.decoder = vt.handle((slot) => vt.fn('ghostty_snapshot_decoder_new')(0, slot, r));
      const option = (name: string, value: number) => {
        vt.dv().setUint32(r, value, true);
        check(vt.fn('ghostty_snapshot_decoder_set')(this.decoder, vt.enumValue('GhosttySnapshotDecoderOption', name), r));
      };
      option('MAX_CONTINUATION_BYTES', CONTINUATION_LIMIT);
      if (retain) option('RETAIN_CONTINUATION', 1);
    } catch (e) {
      this.dispose();
      throw e;
    }
  }

  get consumed() {
    return offset(this.vt, this.decoder, this.reader);
  }

  get historyRows() {
    const vt = this.vt;
    check(
      vt.fn('ghostty_snapshot_decoder_get')(this.decoder, vt.enumValue('GhosttySnapshotDecoderData', 'HISTORY_ROWS_PRIMARY'), this.reader),
    );
    return Number(vt.dv().getBigUint64(this.reader, true));
  }

  /** At a node the whole checkpoint is available in one delivery. */
  decode(bytes: Uint8Array): number {
    return this.open(bytes, 'decode', true);
  }

  ready(prefix: Uint8Array, exact = true): number {
    return this.open(prefix, 'ready', exact);
  }

  private open(bytes: Uint8Array, operation: 'ready' | 'decode', exact: boolean) {
    this.source = bytes;
    const t = this.vt.handle((slot) => this.vt.fn(`ghostty_snapshot_decoder_${operation}`)(this.decoder, slot));
    try {
      if (exact) this.expectOffset(bytes.length);
      return t;
    } catch (e) {
      this.dispose();
      this.vt.fn('ghostty_terminal_free')(t);
      throw e;
    }
  }

  readHistory(rows: number) {
    const vt = this.vt;
    while (rows > 0) {
      const rc = this.vt.fn('ghostty_snapshot_decoder_next')(this.decoder);
      if (rc === NO_VALUE) break;
      check(rc);
      if (rows === Infinity) continue;
      check(vt.fn('ghostty_snapshot_decoder_get')(this.decoder, vt.enumValue('GhosttySnapshotDecoderData', 'PROGRESS_ROWS'), this.reader));
      rows -= vt.dv().getUint32(this.reader, true);
    }
  }

  /** Attaches the complete snapshot buffer for incremental history decoding. */
  beginHistory(bytes: Uint8Array) {
    this.source = bytes;
  }

  /** Decodes history pages for up to `budgetMs` (always advancing at least one
   * page, capped at `maxSteps`). Returns true once all history pages have been
   * decoded and the checkpoint boundary matches the full buffer length. */
  stepHistory(budgetMs = 4, maxSteps = Infinity): boolean {
    const next = this.vt.fn('ghostty_snapshot_decoder_next');
    const deadline = performance.now() + budgetMs;
    let steps = 0;
    while (steps < maxSteps) {
      const rc = next(this.decoder);
      if (rc === NO_VALUE) {
        this.expectOffset(this.source.length);
        return true;
      }
      check(rc);
      steps++;
      if (steps < maxSteps && performance.now() >= deadline) return false;
    }
    return false;
  }

  expectComplete() {
    this.expectOffset(this.source.length);
  }

  finish(bytes: Uint8Array) {
    this.beginHistory(bytes);
    this.readHistory(Infinity);
    this.expectOffset(bytes.length);
  }

  private expectOffset(n: number) {
    if (this.consumed !== n) throw new Error('libghostty-vt: unexpected checkpoint boundary');
  }

  dispose() {
    if (!this.vt.readers.delete(this.reader)) return;
    if (this.decoder) this.vt.fn('ghostty_snapshot_decoder_free')(this.decoder);
    this.vt.free(this.reader, this.vt.size('GhosttyReader'));
    this.source = new Uint8Array();
  }
}
