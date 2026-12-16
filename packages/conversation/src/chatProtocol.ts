// Transport-agnostic chat client protocol contracts shared by the desktop chat
// plugin (plugins/chat) and the Mobile PWA (mobile/src/chat): chat commands,
// subscription lifecycle types, and live link state.
import { isObject } from './model/decode';
import type { ChatError, ChatEvent, ChatInfo, ContentBlock, Delivery, Usage } from './model/types';
import { COMMAND_OPS, HubCode } from '@workspace/hub-contract/chatPage';
import type { PermissionReply, QuestionReply, RewindOptions } from './source';
export { COMMAND_OPS };

export type Event = ChatEvent;
export type CommandOp = (typeof COMMAND_OPS)[number];

// Each public operation must specify its payload. The transport supplies
// the command id. Only the hub may append its managed configuration.
interface Payload {
  prompt: { content: ContentBlock[]; clientId?: string; delivery?: Delivery };
  cancel: unknown;
  permission: { request: string } & PermissionReply;
  answer: { request: string } & QuestionReply;
  set_config: { config: string; value: string };
  cancel_queued: { message: string };
  steer_queued: { message: string; delivery: 'steer' | 'interrupt' };
  compact: { instructions?: string };
  rename: { title: string };
  handoff: unknown;
  stop_task: { task: string };
  rewind: { seq: number } & RewindOptions;
}
export type Command = { [Op in CommandOp]: { op: Op } & Payload[Op] }[CommandOp];

/** Window metadata returned with an `attached` reply when windowed by tail/around. */
export interface AttachedWindow {
  replayFrom?: number;
  replayTo?: number;
  hasLater?: boolean;
  /** The queued events of messages still waiting from before the window
   * (the host's Response.queued), the oldest first. */
  queued?: Event[];
}

/** What a subscription tells its owner, in the order the hub sent it. */
export interface SubHandler {
  /** The last stored seq the owner has: attaching again sends the stored
   * events after it. */
  from(): number;
  /** Optional local-first window request when attaching cold (from() === 0). */
  window?(): { tail?: number; around?: number } | undefined;
  /** The hub attached the chat: the chat as the host states it, the
   * lowest stored seq; again after the page's connection came back; optional
   * window bounds when the host replayed a tail or around window. */
  attached(chat: Record<string, unknown>, first: number | undefined, again: boolean, win?: AttachedWindow): void;
  event(ev: Event): void;
  /** The hub ended the subscription (the machine left, the chat is gone,
   * the plugin was turned off, too many): it is over; the owner may
   * attach again. */
  detached(error: ChatError): void;
  /** The page's connection dropped: the subscription waits for it to come
   * back, when it attaches again by itself. */
  offline?(): void;
}

export const seqOf = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined);

/** The hub can end a subscription after dispatch, before the host's reply. */
export const uncertainChatAck = (code: string) => code === HubCode.Lost || code === HubCode.Offline || code === HubCode.NotAttached;

type AttachRequest = { from: number } | { tail?: number; around?: number };
type Phase = { kind: 'waiting'; again: boolean } | { kind: 'attaching'; again: boolean; request: AttachRequest } | { kind: 'attached' };

// The socket and the phone's operation link each own their subscriptions.
// The request object also identifies a single in-flight attach on that link.
export class ChatSubscription {
  private phase: Phase = { kind: 'waiting', again: false };
  constructor(
    readonly id: string,
    readonly m: string,
    readonly chat: string,
    readonly handler: SubHandler,
  ) {}

  get started() {
    return this.phase.kind !== 'waiting';
  }

  begin(): AttachRequest | undefined {
    if (this.phase.kind !== 'waiting') return;
    const from = this.handler.from();
    const win = from > 0 ? undefined : this.handler.window?.();
    const request =
      from > 0
        ? { from }
        : {
            ...(win?.tail && win.tail > 0 ? { tail: win.tail } : {}),
            ...(win?.around && win.around > 0 ? { around: win.around } : {}),
          };
    this.phase = { kind: 'attaching', again: this.phase.again, request };
    return request;
  }

  awaiting(request: AttachRequest) {
    return this.phase.kind === 'attaching' && this.phase.request === request;
  }

  offline() {
    if (this.phase.kind === 'waiting') return;
    this.phase = { kind: 'waiting', again: this.phase.kind === 'attached' || this.phase.again };
    this.handler.offline?.();
  }

  attached(msg: Record<string, unknown>) {
    if (this.phase.kind !== 'attaching') return;
    const { again } = this.phase;
    this.phase = { kind: 'attached' };
    const replayFrom = seqOf(msg.replayFrom);
    const replayTo = seqOf(msg.replayTo);
    const hasLater = msg.hasLater === true;
    let win: AttachedWindow | undefined;
    if (replayFrom !== undefined || replayTo !== undefined || hasLater) {
      win = {};
      if (replayFrom !== undefined) win.replayFrom = replayFrom;
      if (replayTo !== undefined) win.replayTo = replayTo;
      if (hasLater) win.hasLater = true;
      if (Array.isArray(msg.queued)) {
        const queued = msg.queued.filter((e): e is Event => isObject(e) && e.t === 'queued' && typeof e.message === 'string');
        if (queued.length) win.queued = queued;
      }
    }
    this.handler.attached(isObject(msg.chat) ? msg.chat : {}, seqOf(msg.first), again, win);
  }

  event(value: unknown) {
    if (this.phase.kind === 'attached' && isEvent(value)) this.handler.event(value);
  }
}

// Unknown event tags are handled by the conversation reducer.
function isEvent(v: unknown): v is Event {
  return isObject(v) && typeof v.t === 'string';
}

/** A subscription: ends with detach (also before it attached). */
export interface Subscription {
  readonly id: string;
  detach(): void;
}

/** What a source attaches and sends its chat's commands on: the desktop
 * ChatConnection, or another client's transport of the same contract. */
export interface ChatConn {
  /** Subscribes to a chat's events after handler.from() (SubHandler); ends
   * with the subscription's detach. */
  attach(m: string, chat: string, handler: SubHandler): Subscription;
  /** Sends a command on the chat's subscription; resolves once the host took
   * it, rejects with a CommandError otherwise (unsure: it may have been
   * carried out). */
  // The permission event is local context for clients that route approval
  // and rejection separately. It must never be serialized with the command.
  command(m: string, chat: string, cmd: Command, permission?: Event): Promise<void>;
}

/** One page of a chat's stored events (GET /api/m/{id}/p/chat/events). */
export interface EventsPage {
  events: Event[];
  first: number;
  last: number;
  hasEarlier: boolean;
  hasLater: boolean;
}

/** Where an attached chat's subscription is: attaching, attached, waiting
 * for the client's connection or the machine (offline), the chat is no more
 * (gone), or the hub refused it (failed, with the error). */
export type ChatLink = 'attaching' | 'attached' | 'offline' | 'gone' | 'failed';

/** What an attached chat states as reported by ChatSourceCore. */
export interface ChatLivePatch {
  link: ChatLink;
  linkError?: ChatError;
  /** The chat as the host stated it last (attach, info events). */
  info?: ChatInfo;
  /** Its state and why it failed (info and state events). */
  state?: string;
  error?: ChatError;
  usage?: Usage;
}

/** The client's own code of a subscription whose connection was closed for
 * good (close): nothing attaches it again. */
export const CLOSED = 'closed';

/** An error of the hub, read from what it sent; undefined for none. */
export function readError(v: unknown): ChatError | undefined {
  if (!isObject(v)) return undefined;
  const code = typeof v.code === 'string' && v.code ? v.code.slice(0, 64) : 'failed';
  const out: ChatError = { code, message: typeof v.message === 'string' ? v.message.slice(0, 2000) : '' };
  if (typeof v.stderr === 'string' && v.stderr) out.stderr = v.stderr.slice(-16_000);
  return out;
}
