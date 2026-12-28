import type { Channel } from '../proto/channel.ts';
import type { Conn, Stream } from '../proto/hc/conn.ts';
import { HCError, type Attached, type AttachParams, type Exit, type Display } from '../proto/hc/types.ts';
import { linkOf } from '../proto/hublink/streamport.ts';
import { network, ServiceStream } from './network.ts';

export type LiveViewer = { id: number; viewer: number; machine: string; terminal: string; observe: boolean; focused: boolean };
export function recoveredViewers(channel: Channel) {
  const link = linkOf(channel);
  if (!(link instanceof ServiceStream)) return;
  return link.viewers?.map((view) => ({ ...view, stream: new ServiceViewer(view.id, link) }));
}

export type ViewerEvent = { op: 'typed'; view: number } | { op: 'viewClosed'; view: number; exit: Exit | null };
export type ViewerAction =
  | { kind: 'park' | 'play' | 'detach' }
  | { kind: 'resize'; cols: number; rows: number }
  | { kind: 'focus'; focused: boolean }
  | { kind: 'facts'; display: Display };
export type ViewerReply =
  { view: number; attached: Attached } | { error: { message: string; code: number; data?: { hint?: string; kind?: string } } };
export type ViewerStream = Stream | ServiceViewer;

/** The caller validates the authoritative record and announces its stream
 * number before play(). An unapproved attachment has no reader or writer. */
export async function attachViewer(
  conn: Conn,
  ch: Channel,
  viewer: number,
  machineKey: string,
  params: AttachParams,
  signal: AbortSignal,
): Promise<{ stream: ViewerStream; attached: Attached }> {
  const link = linkOf(ch);
  if (!(link instanceof ServiceStream)) return conn.attach(params, { signal });
  const channel = conn.serviceChannel;
  if (!network || channel === undefined) throw Error('terminal transport unavailable');
  const r = await link.attachViewer(channel, viewer, machineKey, params, signal);
  if ('error' in r) throw new HCError(r.error.code, r.error.message, r.error.data?.kind ?? '', r.error.data?.hint ?? '');
  const stream = new ServiceViewer(r.view, link);
  if (signal.aborted) {
    stream.close();
    signal.throwIfAborted();
  }
  return { stream, attached: r.attached };
}

class ServiceViewer {
  private readonly id: number;
  private readonly link: ServiceStream;
  private readonly result = Promise.withResolvers<Exit | null>();
  private input?: () => void;
  private retired = false;

  constructor(id: number, link: ServiceStream) {
    this.id = id;
    this.link = link;
    network!.observe(id, (event) => {
      if (event.op === 'typed') this.input?.();
      else this.finish(event.exit);
    });
  }

  async play(input: () => void): Promise<Exit | null> {
    this.input = input;
    await this.link.flushed();
    if (!this.retired) this.action({ kind: 'play' });
    return this.result.promise;
  }
  private action(action: ViewerAction) {
    void network!.machine({ op: 'controlView', view: this.id, action }).catch(() => this.finish(null));
  }
  private finish(exit: Exit | null) {
    network!.unobserve(this.id);
    this.retired = true;
    this.input = undefined;
    this.result.resolve(exit);
  }
  close() {
    this.action({ kind: 'detach' });
    this.finish(null);
  }
  discardOutput() {
    this.action({ kind: 'park' });
    this.finish(null);
  }
  resize(cols: number, rows: number) {
    this.action({ kind: 'resize', cols, rows });
  }
  focus(focused: boolean) {
    this.action({ kind: 'focus', focused });
  }
  facts(display: Display) {
    this.action({ kind: 'facts', display });
  }
}
