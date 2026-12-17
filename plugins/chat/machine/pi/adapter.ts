// Pi's RPC transport has no per-tool approval protocol. Only full-access
// sessions may run it. Project trust controls project loading independently.
import { randomUUID } from 'node:crypto';
import { installBridge } from './extension.ts';
import { PiStorage } from './storage.ts';
import { bounds, LineOut, MAX_BLOCKS } from '../../../../backend/shared/agents/transcript/events.ts';
import { piMessage } from '../../../../backend/shared/agents/transcript/pi.ts';
import { Notice, noticeMethod } from '../../../../backend/shared/proto/agentproto/index.ts';
import * as chat from '../../../../backend/shared/proto/chatproto/index.ts';
import type { Adapter, PromptParams, Session, Sink, StartParams } from '../adapter.ts';
import type { AgentProcess } from '../agentproc.ts';
import { SessionLifecycle } from '../session-lifecycle.ts';
import { failure, object, PiRpc, type Frame } from './rpc.ts';

const unsupported = async (): Promise<never> => {
  throw failure(chat.Code.Unsupported);
};
const STOP = { grace: 2000, term: 5000 };

/** Mutually exclusive single-turn phases of a Pi session. */
export type PiTurn =
  | { readonly kind: 'idle' }
  | { readonly kind: 'running'; readonly stopReason: string; readonly message: string }
  | { readonly kind: 'cancelling'; readonly message: string };

const IDLE_PI_TURN: Extract<PiTurn, { kind: 'idle' }> = { kind: 'idle' };

export function createPiTurn(): PiTurn {
  return IDLE_PI_TURN;
}

export function beginPiTurn(message: string = randomUUID()): Extract<PiTurn, { kind: 'running' }> {
  return { kind: 'running', stopReason: 'end_turn', message };
}

export function rotatePiTurnMessage(turn: PiTurn, message: string = randomUUID()): PiTurn {
  if (turn.kind === 'idle') return turn;
  return { ...turn, message };
}

export function notePiTurnStopReason(turn: PiTurn, stopReason: string): PiTurn {
  if (turn.kind !== 'running') return turn;
  return { ...turn, stopReason };
}

export function beginPiTurnCancel(turn: PiTurn): PiTurn {
  if (turn.kind !== 'running') return turn;
  return { kind: 'cancelling', message: turn.message };
}

export function finishPiTurn(turn: PiTurn): { readonly next: Extract<PiTurn, { kind: 'idle' }>; readonly reason: string } | null {
  if (turn.kind === 'idle') return null;
  return { next: IDLE_PI_TURN, reason: turn.kind === 'cancelling' ? 'cancelled' : turn.stopReason };
}

class PiSession implements Session {
  readonly pid: number;
  readonly id: string;
  readonly done: Promise<chat.ChatError | undefined>;
  readonly rpc: PiRpc;
  private readonly sink: Sink;
  private readonly log: StartParams['logger'];
  private readonly unknown = new Set<string>();
  private readonly bridge?: ReturnType<typeof installBridge>;
  private readonly session = new SessionLifecycle();
  private turn: PiTurn = createPiTurn();

  constructor(proc: AgentProcess, p: StartParams, sink: Sink, release: () => Promise<void>, bridge?: ReturnType<typeof installBridge>) {
    this.bridge = bridge;
    this.pid = proc.pid;
    this.id = p.resume || p.sessionId;
    this.sink = sink;
    this.log = p.logger;
    this.rpc = new PiRpc(proc, (f) => this.event(f));
    this.done = this.rpc.closed.then(async (err) => {
      await proc.stop(STOP);
      await release().catch(() => this.log('Pi: failed to close session file'));
      return this.session.finish(err).error;
    });
    // A descendant may still hold the pipe after the process itself exits.
    void proc.exited.then(() => proc.stop(STOP)).then(() => this.rpc.close());
  }

  private finish(code?: string) {
    const ended = finishPiTurn(this.turn);
    if (!ended) return;
    this.turn = ended.next;
    if (code || ended.reason === 'error') this.sink.event({ t: 'turn', state: 'error', error: failure(code ?? chat.Code.Failed).error });
    else this.sink.event({ t: 'turn', state: 'end', stopReason: ended.reason });
  }

  private event(f: Frame) {
    if (this.turn.kind === 'idle' || this.session.isStopping) return;
    switch (f.type) {
      case 'agent_start':
      case 'turn_start':
      case 'turn_end':
      case 'tool_execution_start':
      case 'tool_execution_update':
      case 'tool_execution_end':
        return;
      case 'message_start':
        this.turn = rotatePiTurnMessage(this.turn);
        return;
      case 'message_update': {
        const delta = f.assistantMessageEvent;
        if (!object(delta) || typeof delta.delta !== 'string' || (delta.type !== 'text_delta' && delta.type !== 'thinking_delta')) return;
        const i = delta.contentIndex;
        if (typeof i !== 'number' || !Number.isSafeInteger(i) || i < 0 || i >= MAX_BLOCKS) return;
        const out = new LineOut(bounds());
        this.sink.event({
          t: 'update',
          live: true,
          item: this.turn.message + '-' + i,
          update: {
            sessionUpdate: delta.type === 'text_delta' ? 'agent_message_chunk' : 'agent_thought_chunk',
            content: out.textBlock(delta.delta),
          },
        });
        return;
      }
      case 'message_end': {
        const msg = f.message;
        if (!object(msg) || !(msg.role === 'assistant' || msg.role === 'toolResult')) return;
        const msgId = this.turn.message;
        const out = new LineOut(bounds());
        piMessage(msg, out);
        if (msg.role === 'assistant') {
          const reason =
            msg.stopReason === 'error'
              ? 'error'
              : msg.stopReason === 'aborted'
                ? 'cancelled'
                : msg.stopReason === 'length'
                  ? 'max_tokens'
                  : 'end_turn';
          this.turn = notePiTurnStopReason(this.turn, reason);
        }
        for (const [i, { ev }] of out.made.entries()) {
          if (ev.t !== 'update' || !object(ev.update)) continue;
          const item = typeof ev.update.toolCallId === 'string' ? ev.update.toolCallId : msgId + '-' + i;
          this.sink.event({ t: 'update', item, update: ev.update });
        }
        return;
      }
      case 'agent_end':
        if (f.willRetry !== true || this.turn.kind === 'cancelling') this.finish();
        return;
      default: {
        if (typeof f.type === 'string' && /^[a-z_]{1,64}$/.test(f.type) && this.unknown.size < 64 && !this.unknown.has(f.type)) {
          this.unknown.add(f.type);
          this.log('Pi: unknown event ' + f.type);
        }
      }
    }
  }

  async prompt(p: PromptParams, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.turn.kind !== 'idle') throw failure(chat.Code.Busy);
    if (this.session.isStopping) throw failure(chat.Code.Ended);
    try {
      this.bridge?.verify();
    } catch (e) {
      this.rpc.close();
      throw e;
    }
    const text = p.content
      .map((c) => {
        if (!object(c) || c.type !== 'text' || typeof c.text !== 'string') throw failure(chat.Code.Unsupported);
        return c.text;
      })
      .join('\n');
    const message = p.handoffContext ? p.handoffContext + '\n\n' + text : text;
    if (!p.recorded) this.sink.event({ t: 'user', content: p.content, clientId: p.clientId });
    this.turn = beginPiTurn();
    this.sink.event({ t: 'turn', state: 'start' });
    try {
      const data = await this.rpc.call('prompt', { message }, signal);
      if (object(data) && data.disposition === 'handled') this.finish();
    } catch (e) {
      // A lost acknowledgement cannot prove the agent is idle.
      if (signal.aborted) this.rpc.close();
      this.finish(e instanceof chat.ChatProtoError ? e.code : chat.Code.Failed);
      throw e;
    }
  }
  async cancel(signal: AbortSignal) {
    if (this.turn.kind === 'idle') return;
    this.turn = beginPiTurnCancel(this.turn);
    try {
      await this.rpc.call('abort', {}, signal);
      this.finish();
    } catch (e) {
      this.rpc.close();
      throw e;
    }
  }
  cancelQueued = unsupported;
  setConfig = unsupported;
  compact = unsupported;

  async close() {
    this.session.beginClose();
    this.rpc.close();
    await this.done;
  }
}

export function piAdapter(base: string): Adapter {
  const storage = new PiStorage(base);
  return {
    forget: (id) => storage.forget(id),
    meta: { runtime: 'process', partialForkBy: 'none' },
    sessions: unsupported,
    history: unsupported,
    async start(p, sink, signal) {
      if (!p.settings.allowFull || p.options.mode !== chat.Mode.Full) throw failure(chat.Code.NotAllowed);
      if ((p.resume && p.sessionId) || p.side || p.httpMcpServers?.length || p.firstTurnPreamble || p.options.effort)
        throw failure(chat.Code.Unsupported);
      const model = p.options.model;
      const match = model ? /^([A-Za-z0-9][A-Za-z0-9_-]{0,63})\/([A-Za-z0-9][A-Za-z0-9._/-]{0,126})$/.exec(model) : undefined;
      if (model && !match) throw failure(chat.Code.BadRequest);
      if (!p.chatId) throw failure(chat.Code.BadRequest);
      signal.throwIfAborted();
      const lease = await storage.acquire(p.chatId, p.resume || p.sessionId, p.cwd, !!p.resume);
      let session: PiSession;
      let bridge: ReturnType<typeof installBridge>;
      const release = async () => {
        try {
          bridge?.remove();
        } catch {
          p.logger('Pi: extension changed, skipped removal');
        }
        await lease.close();
      };
      try {
        signal.throwIfAborted();
        bridge = installBridge(lease.dir, p);
        bridge?.verify();
        const proc = await p.procs.spawn(
          [
            ...p.argv,
            '--mode',
            'rpc',
            ...(match ? ['--provider', match[1]!, '--model', match[2]!] : []),
            ...(bridge ? ['-e', bridge.file] : []),
            p.trusted ? '--approve' : '--no-approve',
            '--session-dir',
            lease.dir,
            '--session',
            lease.file,
          ],
          {
            cwd: p.cwd,
            env: p.env,
          },
        );
        session = new PiSession(proc, p, sink, release, bridge);
      } catch (e) {
        await release();
        throw e;
      }
      try {
        const state = await session.rpc.call('get_state', {}, signal);
        if (
          !object(state) ||
          state.sessionId !== session.id ||
          state.sessionFile !== lease.file ||
          (!p.resume && state.messageCount !== 0) ||
          state.isStreaming !== false
        )
          throw failure(chat.Code.Protocol);
        signal.throwIfAborted();
        if (match && (!object(state.model) || state.model.provider !== match[1] || state.model.id !== match[2]))
          throw failure(chat.Code.Unsupported);
        if (bridge) bridge.ready(await session.rpc.call('get_commands', {}, signal));
        if (!p.trusted) sink.event({ t: 'notice', method: noticeMethod(Notice.UntrustedFolder), params: { cwd: p.cwd } });
        sink.update((c) => {
          c.sessionId = session.id;
          c.config = [
            {
              id: 'mode',
              category: chat.Category.Mode,
              type: 'select',
              name: 'mode',
              currentValue: chat.Mode.Full,
              options: [{ name: 'full', value: chat.Mode.Full, full: true }],
            },
          ];
        });
        return session;
      } catch (e) {
        await session.close();
        throw e;
      }
    },
  };
}
