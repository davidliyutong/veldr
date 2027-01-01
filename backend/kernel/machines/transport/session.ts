// Multiplexed sessions to machines' agents, which machines' nodes serve:
// Yamux over the node's socket (local.ts) or ssh stdio (ssh.ts), or QUIC
// via QuicMux after a hitless transport upgrade.
import { SessionPackages } from '../package-sync.ts';
import { randomBytes } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { MAX_BODY, Op, readBody, readLine, writeLine, type Header, type Reply, type Stat } from '#shared/proto/agentproto/index.ts';
import { write } from '#shared/lib/streamio.ts';
import { Reader } from '#shared/lib/streamio.ts';
import { isStreamMux, type MuxStream, type StreamMux, type TransportKind } from '#shared/proto/mux.ts';
import { createYamux, closeStream } from '#shared/proto/yamux.ts';

/** Names this hub to the nodes it reaches (NodeHello.client): random, the
 * same for all its sessions while the process runs. */
export const CLIENT_ID = randomBytes(8).toString('hex');

/** How long a reply may take when the caller gives no deadline of its own,
 * so a stream whose reply never comes ends. */
export let replyTimeoutMs = 60_000;
/** For tests. */
export function setReplyTimeout(ms: number): void {
  replyTimeoutMs = ms;
}

/** A stream the agent answered: write to stream; read what follows the
 * reply from reader (reader.release() hands the rest on to a pipe). */
export interface AgentStream {
  stream: MuxStream;
  reader: Reader;
}

export { closeStream };

export class AgentError extends Error {
  /** The agent's reply when it refused. */
  readonly reply?: Reply;

  constructor(message: string, reply?: Reply) {
    super(message);
    this.reply = reply;
  }
}

/** A live connection to one agent. */
export class Session {
  private readonly mux: StreamMux;
  readonly transport: TransportKind;
  get transportIdentity(): string {
    return 'identity' in this.mux && typeof this.mux.identity === 'string' ? this.mux.identity : '';
  }
  private ended = false;
  private readonly retirement = new AbortController();
  /** Operations tied to the current peer must stop on replacement, even
   * while ordinary streams on this session are allowed to drain. */
  readonly retired = this.retirement.signal;
  readonly packages = new SessionPackages(this);
  private lostSuppressed = false;
  private reason: Error | null = null;
  private waiters: Array<() => void> = [];

  private readonly closer?: () => void;
  private readonly lost?: () => void | Promise<void>;
  private livenessProbe: Promise<boolean> | null = null;

  /** Starts a session over conn (a StreamMux directly, or a raw Duplex wrapped
   * in Yamux). lost runs when the session ends on its own (the connection
   * failed or the keepalive timed out), before closer; not when it is closed
   * with close() or after suppressLost(). */
  constructor(conn: Duplex | StreamMux, closer?: () => void, lost?: () => void | Promise<void>) {
    this.closer = closer;
    this.lost = lost;
    this.mux = isStreamMux(conn) ? conn : createYamux(conn, true);
    this.transport = this.mux.kind;
    this.mux.onClose(() => void this.finish(new Error('agent session closed'), this.lostSuppressed ? undefined : lost));
  }

  /** Marks this session as superseded so its lost callback does not fire if
   * the underlying transport drops while draining. */
  suppressLost(): void {
    this.lostSuppressed = true;
    this.retirement.abort();
  }

  /** Marks this session as draining in the native host so a workspace crash
   * during the drain window never re-adopts this superseded transport. */
  markDraining(): void {
    if ('markDraining' in this.mux && typeof this.mux.markDraining === 'function') {
      this.mux.markDraining();
    }
  }

  /** Ends the session once; before runs only for the call that ends it. */
  async finish(err: Error, before?: () => void | Promise<void>): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    this.reason = err;
    this.retirement.abort();
    this.mux.close();
    try {
      if (before) await before();
    } finally {
      this.closer?.();
      for (const w of this.waiters) w();
      this.waiters = [];
    }
  }

  /** Tears the session down. */
  close(): void {
    void this.finish(new Error('closed'));
  }

  /** Actively verifies peer responsiveness (e.g. after OS wake-from-sleep).
   * Uses mux.ping when available (Yamux), otherwise a read-only Op.Hello
   * request (QUIC). On failure, tears down the session via finish(..., lost)
   * so any stuck SSH ControlMaster is stopped and the machine reconnects
   * immediately instead of waiting for background keepalive timeouts. */
  probeLiveness(timeoutMs = 5_000): Promise<boolean> {
    if (this.ended) return Promise.resolve(false);
    if (this.livenessProbe) return this.livenessProbe;
    const probe = (async () => {
      try {
        if (this.mux.ping) await this.mux.ping(timeoutMs);
        else await this.request({ op: Op.Hello }, { timeoutMs });
        return !this.ended;
      } catch (e) {
        await this.finish(e instanceof Error ? e : new Error('liveness probe failed'), this.lostSuppressed ? undefined : this.lost);
        return false;
      }
    })();
    this.livenessProbe = probe;
    void probe.finally(() => {
      if (this.livenessProbe === probe) this.livenessProbe = null;
    });
    return probe;
  }

  /** Resolves when the session ends. */
  done(): Promise<void> {
    return this.ended ? Promise.resolve() : new Promise((r) => this.waiters.push(r));
  }

  /** Why the session ended; null while it is open. */
  get err(): Error | null {
    return this.reason;
  }

  get closed(): boolean {
    return this.ended;
  }

  /** Opens a stream with header h and waits for the agent's reply. body is
   * written right after the header line, before the reply is read: an op's
   * data that does not fit the line (a plugin's params, params_length). The
   * reply comes within replyTimeoutMs unless timeoutMs says otherwise:
   * actions that answer only after their work (a scan, a push) give a
   * longer one. */
  async open(
    h: Header,
    opts: { signal?: AbortSignal; timeoutMs?: number; body?: Uint8Array } = {},
  ): Promise<{ conn: AgentStream; reply: Reply }> {
    const { signal } = opts;
    if (signal?.aborted) throw signal.reason;
    let st: MuxStream | undefined;
    let timedOut = false;
    let abandoned = false;
    let rejectOpen: ((err: unknown) => void) | null = null;
    const timer = setTimeout(() => {
      timedOut = true;
      if (st) st.destroy(new Error('timeout'));
      else {
        abandoned = true;
        rejectOpen?.(new AgentError(`agent ${h.op}: no reply in time`));
      }
    }, opts.timeoutMs ?? replyTimeoutMs);
    const onAbort = () => {
      if (st) st.destroy(new Error('aborted'));
      else {
        abandoned = true;
        rejectOpen?.(signal!.reason);
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const opened = await new Promise<MuxStream>((resolve, reject) => {
        rejectOpen = reject;
        this.mux.open().then(
          (s) => {
            if (abandoned) {
              closeStream(s);
              return;
            }
            rejectOpen = null;
            st = s;
            // Avoid unhandled 'error' events when abort/timeout destroys st before
            // Reader attaches or after reader.release() detaches its listener.
            s.on('error', () => {});
            resolve(s);
          },
          (err) => {
            if (abandoned) return;
            rejectOpen = null;
            reject(err);
          },
        );
      });
      const reader = new Reader(opened, !!opened.readControlLine);
      const failed = (e: unknown): never => {
        reader.releaseRaw();
        closeStream(opened);
        if (signal?.aborted) throw signal.reason;
        if (timedOut) throw new AgentError(`agent ${h.op}: no reply in time`);
        throw new AgentError(`agent ${h.op}: ${(e as Error).message}`);
      };
      if (signal?.aborted) failed(signal.reason);
      if (timedOut) failed(new Error('timeout'));
      await writeLine(opened, h).catch(failed);
      if (opts.body?.length) await write(opened, opts.body).catch(failed);
      const rep = await readLine<Reply>(opened.readControlLine ? { line: (max) => opened.readControlLine!(max) } : reader).catch(failed);
      if (!rep.ok) {
        reader.releaseRaw();
        closeStream(opened);
        throw new AgentError(`agent ${h.op}: ${rep.error ?? ''}`, rep);
      }
      if (rep.entries_length && rep.entries_length > 0) {
        // A listing too large for the line follows it (fs.list).
        if (rep.entries_length > MAX_BODY) failed(new Error(`agentproto: body of ${rep.entries_length} bytes`));
        rep.entries = (await readBody(reader, rep.entries_length).catch(failed)) as Stat[];
        rep.entries_length = 0;
      }
      return { conn: { stream: opened, reader }, reply: rep };
    } finally {
      rejectOpen = null;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /** Opens a stream, returns the reply and closes the stream. */
  async request(h: Header, opts: { signal?: AbortSignal; timeoutMs?: number; body?: Uint8Array } = {}): Promise<Reply> {
    const { conn, reply } = await this.open(h, opts);
    conn.reader.releaseRaw();
    closeStream(conn.stream);
    return reply;
  }

  /** Streams the agent opens (VS Code bridge connections, vault requests,
   * a node's drain). */
  accept(): Promise<MuxStream> {
    return this.mux.accept();
  }
}
