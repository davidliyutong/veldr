// The phone's chat connection (packages/conversation/src/chatProtocol.ts ChatConn):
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
import {
  ChatSubscription,
  type ChatConn,
  type Command,
  type Event,
  type SubHandler,
  type Subscription,
} from '@workspace/conversation/chatProtocol';
import { optionDecision } from '../model/approvals.ts';
import { CommandError } from '@workspace/conversation/chatSourceCore';
import {
  MobileActionUncertainError,
  type MobileOpHandle,
  type MobileOpsClient,
  type MobileWireEvent,
  type MobileWireReply,
} from '../ops/index.ts';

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
  private readonly subs = new Map<string, ChatSubscription>();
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
    const sub = new ChatSubscription(ref, m, chat, handler);
    this.subs.set(ref, sub);
    if (this.ops.connected) this.send(sub);
    return { id: ref, detach: () => this.detach(ref) };
  }

  command(m: string, chat: string, cmd: Command, permission?: Event): Promise<void> {
    const ops = this.ops;
    if (cmd.op === 'prompt') {
      const blocks = cmd.content;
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
      const request = cmd.request;
      if (cmd.cancelled || !cmd.option) {
        return outcome(() => ops.call('chat.deny', { machineId: m, chatId: chat, approvalId: request, cancelled: true }));
      }
      const decision =
        permission?.t === 'permission' && permission.id === request && Array.isArray(permission.options)
          ? optionDecision(permission.options, cmd.option)
          : undefined;
      if (!decision) return Promise.reject(new CommandError('not_found'));
      const op = decision === 'deny' ? 'chat.deny' : 'chat.approve';
      return outcome(() => ops.call(op, { machineId: m, chatId: chat, approvalId: request, optionId: cmd.option }));
    }
    if (cmd.op === 'answer') {
      return outcome(() =>
        ops.call('chat.answer', {
          machineId: m,
          chatId: chat,
          questionId: cmd.request,
          ...(cmd.cancelled ? { cancelled: true } : { answers: cmd.answers }),
        }),
      );
    }
    const target = { machineId: m, chatId: chat };
    switch (cmd.op) {
      case 'cancel':
        return outcome(() => ops.call('chat.cancel', target));
      case 'set_config':
        return outcome(() => ops.call('chat.configure', { ...target, config: cmd.config, value: cmd.value }));
      case 'cancel_queued':
        return outcome(() => ops.call('chat.withdraw', { ...target, message: cmd.message }));
      case 'steer_queued':
        return outcome(() => ops.call('chat.steer', { ...target, message: cmd.message, delivery: cmd.delivery }));
      case 'compact':
        return outcome(() => ops.call('chat.compact', { ...target, ...(cmd.instructions ? { instructions: cmd.instructions } : {}) }));
      case 'stop_task':
        return outcome(() => ops.call('chat.stopTask', { ...target, task: cmd.task }));
      case 'rewind':
      case 'rename':
      case 'handoff':
        return Promise.reject(new CommandError('unsupported'));
    }
  }

  private send(sub: ChatSubscription): void {
    const request = sub.begin();
    if (!request) return;
    const failed = (code: string) => {
      if (sub.awaiting(request)) this.end(sub, code);
    };
    let promise: Promise<MobileWireReply>;
    try {
      promise = this.ops.call('chat.subscribe', {
        machineId: sub.m,
        chatId: sub.chat,
        ref: sub.id,
        ...request,
      }).promise;
    } catch {
      queueMicrotask(() => failed('too_many'));
      return;
    }
    promise.then(
      (reply) => {
        if (!reply.ok) failed(reply.error ?? 'failed');
      },
      // A channel can fail to open while the session stays up. A dropped
      // session has already retired this request.
      () => failed('lost'),
    );
  }

  /** The Hub ended the subscription, or would not attach it: its source
   * decides whether to attach again. */
  private end(sub: ChatSubscription, code: string): void {
    if (this.subs.get(sub.id) !== sub) return;
    this.subs.delete(sub.id);
    sub.handler.detached({ code, message: '' });
  }

  private detach(ref: string): void {
    const sub = this.subs.get(ref);
    if (!sub) return;
    this.subs.delete(ref);
    if (!this.ops.connected || !sub.started) return;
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
    for (const sub of [...this.subs.values()]) sub.offline();
  }

  private event(ev: MobileWireEvent): void {
    const d = ev.data;
    const ref = typeof d.ref === 'string' ? d.ref : '';
    if (!ref) return;
    const sub = this.subs.get(ref);
    if (!sub) return;
    if (ev.event === 'chat.attached') return sub.attached(d);
    if (ev.event === 'chat.event') return sub.event(d.ev);
    if (ev.event === 'session.notice' && d.kind === 'chat.detached') {
      this.end(sub, typeof d.code === 'string' ? d.code : 'detached');
    }
  }
}
