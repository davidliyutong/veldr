// The phone's chat connection (web/src/conversation/chatProtocol.ts ChatConn):
// the chat sources' subscriptions and commands on the phone's operations
// (MobileOpsClient), so that what the chat pages do keeps the operation
// set's guards: the device class's routes, the bounded queues, and an
// answer, message or other command whose outcome is unknown never sent again
// by itself.
//
// Each subscription is a view's (chat.subscribe under a name of its own,
// ref) of the session's chat channel, told back by name: its attach's answer
// (chat.attached), its events (chat.event) and the Hub's end of it
// (session.notice chat.detached). When the session ends the subscriptions
// wait (offline); when a session comes they attach again after the last
// stored event their source has (handler.from()), so only what came
// meanwhile is sent.
import type { AttachedWindow, ChatConn, Command, Event, SubHandler, Subscription } from '../../../web/src/conversation/chatProtocol.ts';
import { CommandError } from '../../../web/src/conversation/chatSourceCore.ts';
import {
  MobileActionUncertainError,
  type MobileChatOp,
  type MobileOpHandle,
  type MobileOpParams,
  type MobileOpsClient,
  type MobileWireEvent,
  type MobileWireReply,
} from '../ops/index.ts';

interface Sub {
  readonly ref: string;
  readonly m: string;
  readonly chat: string;
  readonly handler: SubHandler;
  /** Its attach was answered on the current session. */
  attached: boolean;
  /** It attached once already (an attach after that is again). */
  once: boolean;
  /** Bumped by each attach and each end of a session: an answer of an
   * earlier one is not its. */
  gen: number;
}

/** The permission options whose kinds it keeps, the oldest dropped first. */
const MAX_OPTION_KINDS = 1024;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const seqOf = (v: unknown): number | undefined => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined);

/** Declarative mapping from `chatProtocol` command tags to mobile v1 ops. */
type SimpleChatCmdMap = {
  readonly [K in 'cancel' | 'set_config' | 'cancel_queued' | 'steer_queued' | 'compact' | 'stop_task']: (
    machineId: string,
    chatId: string,
    cmd: Command,
  ) => { readonly op: MobileChatOp; readonly params: MobileOpParams[MobileChatOp] };
};

const SIMPLE_CHAT_COMMANDS: SimpleChatCmdMap = {
  cancel: (machineId, chatId) => ({ op: 'chat.cancel', params: { machineId, chatId } }),
  set_config: (machineId, chatId, cmd) => ({
    op: 'chat.configure',
    params: { machineId, chatId, config: cmd.config ?? '', value: cmd.value ?? '' },
  }),
  cancel_queued: (machineId, chatId, cmd) => ({
    op: 'chat.withdraw',
    params: { machineId, chatId, message: cmd.message ?? '' },
  }),
  steer_queued: (machineId, chatId, cmd) => ({
    op: 'chat.steer',
    params: { machineId, chatId, message: cmd.message ?? '', delivery: cmd.delivery === 'interrupt' ? 'interrupt' : 'steer' },
  }),
  compact: (machineId, chatId, cmd) => ({
    op: 'chat.compact',
    params: { machineId, chatId, ...(cmd.instructions ? { instructions: cmd.instructions } : {}) },
  }),
  stop_task: (machineId, chatId, cmd) => ({
    op: 'chat.stopTask',
    params: { machineId, chatId, task: cmd.task ?? '' },
  }),
};

/** A command's outcome as the source takes it: an operation the Hub refused
 * is the Hub's code; one whose outcome is unknown (the session ended after
 * it was sent) is unsure, and stays the phone's to send again or not. */
function outcome(run: () => MobileOpHandle): Promise<void> {
  let promise: Promise<MobileWireReply>;
  try {
    promise = run().promise;
  } catch (e) {
    // The operation never left the phone (its queue is full).
    return Promise.reject(new CommandError('busy', e instanceof Error ? e.message : String(e)));
  }
  return promise.then(
    (reply) => {
      if (!reply.ok) throw new CommandError(reply.error ?? 'failed');
    },
    (e: unknown) => {
      const message = e instanceof Error ? e.message : String(e);
      throw e instanceof MobileActionUncertainError
        ? new CommandError('offline', message, undefined, true)
        : new CommandError('offline', message);
    },
  );
}

export class MobileChatConnection implements ChatConn {
  private next = 0;
  private readonly subs = new Map<string, Sub>();
  /** The kinds of the options of the permissions the subscriptions told of,
   * by machine, chat, request and option: whether an answer allows. */
  private readonly optionKinds = new Map<string, string>();

  constructor(private readonly ops: MobileOpsClient) {
    ops.onEvents((ev) => this.event(ev));
    ops.onConnection((up) => (up ? this.connected() : this.dropped()));
  }

  /** The subscriptions it has (tests). */
  get size(): number {
    return this.subs.size;
  }

  attach(m: string, chat: string, handler: SubHandler): Subscription {
    const ref = `v${++this.next}`;
    const sub: Sub = { ref, m, chat, handler, attached: false, once: false, gen: 0 };
    this.subs.set(ref, sub);
    if (this.ops.connected) this.send(sub);
    return { id: ref, detach: () => this.detach(ref) };
  }

  command(m: string, chat: string, cmd: Command): Promise<void> {
    const ops = this.ops;
    if (cmd.op === 'prompt') {
      const blocks = cmd.content ?? [];
      // The phone's operation carries text: an image or a file it cannot.
      if (blocks.some((b) => b.type !== 'text')) return Promise.reject(new CommandError('unsupported'));
      const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      return outcome(() =>
        ops.call('chat.send', {
          machineId: m,
          chatId: chat,
          text,
          ...(cmd.clientId ? { clientId: cmd.clientId } : {}),
          ...(cmd.delivery ? { delivery: cmd.delivery } : {}),
        }),
      );
    }
    if (cmd.op === 'permission') {
      const request = cmd.request ?? '';
      if (cmd.cancelled || !cmd.option) {
        return outcome(() => ops.call('chat.deny', { machineId: m, chatId: chat, approvalId: request, cancelled: true }));
      }
      const kind = this.optionKinds.get(`${m}\u0000${chat}\u0000${request}\u0000${cmd.option}`) ?? '';
      const op = kind.startsWith('reject') ? 'chat.deny' : 'chat.approve';
      return outcome(() => ops.call(op, { machineId: m, chatId: chat, approvalId: request, optionId: cmd.option }));
    }
    if (cmd.op === 'answer') {
      return outcome(() =>
        ops.call('chat.answer', {
          machineId: m,
          chatId: chat,
          questionId: cmd.request ?? '',
          ...(cmd.cancelled ? { cancelled: true } : { answers: cmd.answers ?? {} }),
        }),
      );
    }
    const mapper = SIMPLE_CHAT_COMMANDS[cmd.op as keyof SimpleChatCmdMap];
    if (mapper) {
      const { op, params } = mapper(m, chat, cmd);
      return outcome(() => ops.invoke(op, params));
    }
    // Rewinding, renaming and the rest are the desktop app's.
    return Promise.reject(new CommandError('unsupported'));
  }

  private send(sub: Sub): void {
    const gen = ++sub.gen;
    const from = sub.handler.from();
    const win = from > 0 ? undefined : sub.handler.window?.();
    let promise: Promise<MobileWireReply>;
    try {
      promise = this.ops.call('chat.subscribe', {
        machineId: sub.m,
        chatId: sub.chat,
        ref: sub.ref,
        ...(from > 0 ? { from } : {}),
        ...(win?.tail ? { tail: win.tail } : {}),
        ...(win?.around ? { around: win.around } : {}),
      }).promise;
    } catch {
      queueMicrotask(() => this.end(sub, gen, 'too_many'));
      return;
    }
    promise.then(
      (reply) => {
        if (!reply.ok) this.end(sub, gen, reply.error ?? 'failed');
      },
      // The session ended: dropped() told the source.
      () => {},
    );
  }

  /** The Hub ended the subscription, or would not attach it: its source
   * decides whether to attach again. */
  private end(sub: Sub, gen: number, code: string): void {
    if (this.subs.get(sub.ref) !== sub || sub.gen !== gen) return;
    this.subs.delete(sub.ref);
    sub.handler.detached({ code, message: '' });
  }

  private detach(ref: string): void {
    const sub = this.subs.get(ref);
    if (!sub) return;
    this.subs.delete(ref);
    sub.gen++;
    if (!this.ops.connected) return;
    try {
      void this.ops.call('chat.unsubscribe', { machineId: sub.m, chatId: sub.chat, ref }).promise.catch(() => {});
    } catch {
      // a full queue: the subscription ends with the session
    }
  }

  private connected(): void {
    for (const sub of [...this.subs.values()]) this.send(sub);
  }

  private dropped(): void {
    for (const sub of [...this.subs.values()]) {
      sub.attached = false;
      sub.gen++;
      sub.handler.offline?.();
    }
  }

  private event(ev: MobileWireEvent): void {
    const d = ev.data;
    const ref = typeof d.ref === 'string' ? d.ref : '';
    if (!ref) return;
    const sub = this.subs.get(ref);
    if (!sub) return;
    if (ev.event === 'chat.attached') {
      const again = sub.once;
      sub.attached = sub.once = true;
      const replayFrom = seqOf(d.replayFrom);
      const replayTo = seqOf(d.replayTo);
      const queued = Array.isArray(d.queued)
        ? d.queued.filter((e): e is Event => isObject(e) && e.t === 'queued' && typeof e.message === 'string')
        : [];
      const win: AttachedWindow | undefined =
        replayFrom !== undefined || replayTo !== undefined || d.hasLater === true
          ? {
              ...(replayFrom !== undefined ? { replayFrom } : {}),
              ...(replayTo !== undefined ? { replayTo } : {}),
              ...(d.hasLater === true ? { hasLater: true } : {}),
              ...(queued.length ? { queued } : {}),
            }
          : undefined;
      sub.handler.attached(isObject(d.chat) ? d.chat : {}, seqOf(d.first), again, win);
      return;
    }
    if (ev.event === 'chat.event') {
      if (!sub.attached || !isObject(d.ev) || typeof d.ev.t !== 'string') return;
      const e = d.ev;
      if (e.t === 'permission' && typeof e.id === 'string' && Array.isArray(e.options)) {
        for (const o of e.options) {
          if (isObject(o) && typeof o.optionId === 'string' && typeof o.kind === 'string') {
            this.optionKinds.set(`${sub.m}\u0000${sub.chat}\u0000${e.id}\u0000${o.optionId}`, o.kind);
          }
        }
        while (this.optionKinds.size > MAX_OPTION_KINDS) this.optionKinds.delete(this.optionKinds.keys().next().value!);
      }
      sub.handler.event(e as unknown as Event);
      return;
    }
    if (ev.event === 'session.notice' && d.kind === 'chat.detached') {
      this.end(sub, sub.gen, typeof d.code === 'string' ? d.code : 'detached');
    }
  }
}
