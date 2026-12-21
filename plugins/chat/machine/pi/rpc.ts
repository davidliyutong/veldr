// Pi RPC uses LF-delimited JSON. Responses echo both id and command.
// Extension UI requests have their own id space and use cancelled to decline.
import { Readable } from 'node:stream';
import { Reader, EOFError } from '../../../../backend/shared/lib/streamio.ts';
import * as chat from '../../../../backend/shared/proto/chatproto/index.ts';
import type { AgentProcess } from '../agentproc.ts';

export type Frame = Record<string, unknown>;
export const object = (v: unknown): v is Frame => !!v && typeof v === 'object' && !Array.isArray(v);
type Pending = { command: string; finish: (data?: unknown, err?: Error) => void };
export const failure = (code: string) => new chat.ChatProtoError({ code, message: 'Pi RPC: ' + code });

export class PiRpc {
  private readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  private readonly reader: Reader;
  private readonly pending = new Map<string, Pending>();
  private next = 0;
  private ended = false;
  readonly closed: Promise<chat.ChatError>;

  constructor(p: Pick<AgentProcess, 'stdin' | 'stdout'>, event: (frame: Frame) => void, maxLine = chat.MAX_LINE) {
    this.reader = new Reader(Readable.fromWeb(p.stdout as import('node:stream/web').ReadableStream<Uint8Array>));
    this.writer = p.stdin.getWriter();
    this.writer.closed.catch(() => this.close());
    this.closed = this.read(event, maxLine);
  }

  private send(frame: Frame) {
    if (this.ended) throw failure(chat.Code.Ended);
    const bytes = Buffer.from(chat.line(frame));
    if (bytes.length > chat.MAX_LINE + 1) throw failure(chat.Code.TooLarge);
    return this.writer.write(bytes);
  }

  async call(command: string, params: Frame, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted();
    if (this.ended) throw failure(chat.Code.Ended);
    if (this.pending.size >= 32) throw failure(chat.Code.Busy);
    const id = String(++this.next);
    return new Promise((resolve, reject) => {
      const finish = (data?: unknown, err?: Error) => {
        if (!this.pending.delete(id)) return;
        signal.removeEventListener('abort', abort);
        if (err) reject(err);
        else resolve(data);
      };
      const abort = () => finish(undefined, signal.reason ?? failure(chat.Code.Ended));
      this.pending.set(id, { command, finish });
      signal.addEventListener('abort', abort, { once: true });
      try {
        void this.send({ ...params, type: command, id }).catch(() => finish(undefined, failure(chat.Code.Ended)));
      } catch (e) {
        finish(undefined, e as Error);
      }
    });
  }

  private async read(event: (frame: Frame) => void, maxLine: number): Promise<chat.ChatError> {
    try {
      while (!this.ended) {
        const line = await chat.readLine(this.reader, maxLine);
        if (!line.length) continue;
        const frame: unknown = JSON.parse(line.toString('utf8'));
        if (!object(frame)) continue;
        const id = typeof frame.id === 'string' ? frame.id : '';
        if (frame.type === 'response') {
          const p = this.pending.get(id);
          if (!p || p.command !== frame.command) continue;
          if (frame.success === true) p.finish(frame.data);
          else {
            // Error strings may include model output, paths or credentials.
            const err = typeof frame.error === 'string' ? frame.error : '';
            const code = /^No API key found/i.test(err)
              ? chat.Code.AuthRequired
              : /^Unknown command:/i.test(err)
                ? chat.Code.Unsupported
                : chat.Code.Failed;
            p.finish(undefined, failure(code));
          }
        } else if (frame.type === 'extension_ui_request') {
          if (id) await this.send({ type: 'extension_ui_response', id, cancelled: true });
        } else if (typeof frame.method === 'string' && frame.id != null && (id || typeof frame.id === 'number')) {
          await this.send({ jsonrpc: '2.0', id: frame.id, error: { code: -32601, message: 'Method not found' } });
        } else if (typeof frame.type === 'string') event(frame);
      }
      return failure(chat.Code.Ended).error;
    } catch (e) {
      return failure(e === chat.ERR_TOO_LARGE ? chat.Code.TooLarge : e instanceof EOFError ? chat.Code.Ended : chat.Code.Protocol).error;
    } finally {
      this.close();
    }
  }

  close() {
    if (this.ended) return;
    this.ended = true;
    for (const p of this.pending.values()) p.finish(undefined, failure(chat.Code.Ended));
    this.reader.stream.destroy();
    void this.writer.close().catch(() => {});
  }
}
