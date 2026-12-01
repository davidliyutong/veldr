// `<slug> open` in a machine's terminal (docs/features/49-terminal-command.md):
// the machine's node asks over a stream of op term.open (Op.TermOpen),
// probe or open, and the hub answers from what its clients of /api/v1/term
// do: the window of the client that typed into the terminal last shows the
// files (Switchboard.opener), told by a message `open` on its channel. The
// request is the machine's, which the hub trusts no further than its form
// and rate: a window gets only paths of a machine its user may read files
// of, and reads them with that user's access.
import { Bucket } from '#shared/lib/bucket.ts';
import {
  OpenAction,
  OpenCode,
  cleanOpenRequest,
  validOpenRequest,
  writeLine,
  type Header,
  type Reply,
} from '#shared/proto/agentproto/index.ts';
import { closeStream } from '#shared/proto/yamux.ts';
import type { AgentStream } from '#kernel/machines/transport/session.ts';
import type { Switchboard } from './switchboard.ts';

/** The opens a machine may ask for in a burst, and the time each is
 * earned back in. */
export const OPEN_BURST = 16;
export const OPEN_EVERY_MS = 1000;

/** Serves the term.open streams of the machines' nodes. */
export class Opens {
  private readonly rates = new Map<string, Bucket>();
  private readonly board: Pick<Switchboard, 'opener'>;
  private readonly now: () => number;

  constructor(board: Pick<Switchboard, 'opener'>, now: () => number = () => performance.now()) {
    this.board = board;
    this.now = now;
  }

  /** Answers one stream of machine's node. */
  async serve(machine: string, conn: AgentStream, h: Header): Promise<void> {
    const rep = this.answer(machine, h);
    await writeLine(conn.stream, rep).catch(() => {});
    conn.reader.release();
    closeStream(conn.stream);
  }

  /** The reply to header h of machine's node. */
  answer(machine: string, h: Header): Reply {
    const bad = (error: string): Reply => ({ ok: false, code: OpenCode.BadRequest, error });
    if (h.action !== OpenAction.Probe && h.action !== OpenAction.Open) return bad('unknown action');
    if (!validOpenRequest(h.params)) return bad('not a request');
    const req = cleanOpenRequest(h.params);
    const opener = this.board.opener(machine, req.terminal);
    if (h.action === OpenAction.Probe)
      return { ok: true, open: opener ? { typed_ms: Math.max(0, Math.round(this.now() - opener.typed)) } : {} };
    if (!this.rate(machine).take()) return { ok: false, code: OpenCode.Busy, error: 'too many requests' };
    if (!opener) return { ok: false, code: OpenCode.NoWindow, error: 'no window shows the terminal' };
    opener.client.open(machine, req.terminal, req.files);
    return { ok: true };
  }

  /** A removed machine's rate goes with it. */
  forget(machine: string): void {
    this.rates.delete(machine);
  }

  private rate(machine: string): Bucket {
    let b = this.rates.get(machine);
    if (!b) this.rates.set(machine, (b = new Bucket(OPEN_BURST, OPEN_EVERY_MS, this.now)));
    return b;
  }
}
