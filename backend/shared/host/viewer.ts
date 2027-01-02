import { RpcError } from '../../../packages/services/src/rpc.ts';
import type { Channel } from '../proto/channel.ts';
import { decodeExit, openViewer, type Conn, type Stream } from '../proto/hc/conn.ts';
import { Op, readLine, type Reply } from '../proto/agentproto/proto.ts';
import type { Attached, AttachParams, Exit, Display } from '../proto/hc/types.ts';
import { linkOf } from '../proto/hublink/streamport.ts';
import { network, ServiceStream } from './network.ts';

const MAX_FACTS_BYTES = 64 << 10;

function isTerminalViewerError(error: unknown): boolean {
  if (!(error instanceof RpcError)) return true;
  return error.message !== 'invalid_view' && error.message !== 'bad_params';
}

export type ViewerEvent = { op: 'typed'; view: number } | { op: 'viewClosed'; view: number; exit: string | null };
export type ViewerAction =
  | { kind: 'park' | 'play' | 'detach' }
  | { kind: 'resize'; cols: number; rows: number }
  | { kind: 'focus'; focused: boolean }
  | { kind: 'facts' };
export type ViewerGrant = { parent: number; source: number; automatic: boolean; observe: boolean };
export type ViewerStream = Stream | ServiceViewer;

/** The caller validates the authoritative record and announces its stream
 * number before play(). An unapproved attachment has no reader or writer. */
export async function attachViewer(
  conn: Conn,
  ch: Channel,
  viewer: number,
  params: AttachParams,
  signal: AbortSignal,
): Promise<{ stream: ViewerStream; attached: Attached }> {
  const link = linkOf(ch);
  if (!(link instanceof ServiceStream)) return conn.attach(params, { signal });
  const parent = conn.serviceChannel;
  if (!network || !parent) throw Error('terminal transport unavailable');
  const host = network;
  signal.throwIfAborted();
  const channel = (await host.machine({ op: 'open', machine: parent.machine })).value as number;
  // No Duplex reader is started. A cancelled negotiation discards just
  // this sibling, leaving the directory and all other viewers untouched.
  let taken = false;
  try {
    const send = async (data: Buffer) => {
      await host.machine({ op: 'write', channel }, data, signal);
    };
    const line = async (max: number) =>
      Buffer.from((await host.machine({ op: 'line', channel, max }, undefined, signal)).bytes ?? []).toString('utf8');
    const exactly = async (n: number) => {
      const out = Buffer.allocUnsafe(n);
      for (let offset = 0; offset < n;) {
        const exact = Math.min(n - offset, 256 << 10);
        const { bytes } = await host.machine({ op: 'read', channel, exact }, undefined, signal);
        if (bytes?.length !== exact) throw Error('hc: short frame');
        out.set(bytes, offset);
        offset += exact;
      }
      return out;
    };
    await send(Buffer.from(JSON.stringify({ op: Op.HCAPI }) + '\n'));
    if (!(await readLine<Reply>({ line })).ok) throw Error('hc unavailable');
    const attached = await openViewer({ send, line, exactly, readHeader: exactly }, params);
    signal.throwIfAborted();
    const view = await link.attachViewer(channel, viewer, {
      parent: parent.id,
      source: attached.channel,
      observe: !!params.observe,
      automatic: !!attached.automatic_input,
    });
    taken = true;
    const stream = new ServiceViewer(view, link);
    if (signal.aborted) {
      stream.close();
      signal.throwIfAborted();
    }
    return { stream, attached };
  } finally {
    if (!taken) host.releaseChannel(channel);
  }
}

export class ServiceViewer {
  private readonly id: number;
  private readonly link: ServiceStream;
  private readonly result = Promise.withResolvers<Exit | null>();
  private input?: () => void;
  private retired = false;
  private detached = false;

  constructor(id: number, link: ServiceStream) {
    this.id = id;
    this.link = link;
    network!.observe(id, (event) => {
      if (event.op === 'typed') this.input?.();
      else this.finish(decodeExit(event.exit));
    });
  }

  async play(input: () => void): Promise<Exit | null> {
    this.input = input;
    await this.link.flushed();
    if (!this.retired) this.action({ kind: 'play' });
    return this.result.promise;
  }
  private action(action: ViewerAction, data?: Uint8Array) {
    void network!.machine({ op: 'controlView', view: this.id, action }, data).catch((error) => {
      if (isTerminalViewerError(error)) this.finish(null);
    });
  }
  private finish(exit: Exit | null) {
    network!.unobserve(this.id);
    this.retired = true;
    this.input = undefined;
    this.result.resolve(exit);
  }
  close() {
    if (this.detached) return;
    this.detached = true;
    this.action({ kind: 'detach' });
    this.finish(null);
  }
  discardOutput() {
    if (this.retired) return;
    this.action({ kind: 'park' });
    this.finish(null);
  }
  resize(cols: number, rows: number) {
    if (this.retired) return;
    if (!Number.isInteger(cols) || cols < 1 || cols > 0xffff || !Number.isInteger(rows) || rows < 1 || rows > 0xffff) return;
    this.action({ kind: 'resize', cols, rows });
  }
  focus(focused: boolean) {
    if (this.retired) return;
    this.action({ kind: 'focus', focused: !!focused });
  }
  facts(display: Display) {
    if (this.retired) return;
    const data = Buffer.from(JSON.stringify(display));
    if (data.byteLength > MAX_FACTS_BYTES) return;
    this.action({ kind: 'facts' }, data);
  }
}
