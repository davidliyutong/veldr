// Transport-agnostic chat client protocol contracts shared by the desktop chat
// plugin (plugins/chat) and the Mobile PWA (mobile/src/chat): chat commands,
// subscription lifecycle types, and live link state.
// Intentionally free of runtime imports, DOM APIs, WebSocket, desktop shell,
// plugin, and app-store dependencies so every client (and backend wire tests)
// can import it cleanly.
import type { ChatError, ChatEvent, ChatInfo, ContentBlock, Delivery, Usage } from './model/types';

/** An event of a chat (chatproto.Event). */
export type Event = ChatEvent;

/** The operations of a command (chatproto.Op*), each answered by an ack. */
export const COMMAND_OPS = [
  'prompt',
  'cancel',
  'permission',
  'answer',
  'set_config',
  'cancel_queued',
  'steer_queued',
  'compact',
  'rename',
  'handoff',
  'stop_task',
  'rewind',
] as const;
export type CommandOp = (typeof COMMAND_OPS)[number];

/** A command for an attached chat (chatproto.Command). The hub sets its
 * id; the page names the command in ClientMessage.id. */
export interface Command {
  op: CommandOp;
  id?: string;
  /** prompt, rewind: ACP content blocks (text, image, resource_link). */
  content?: ContentBlock[];
  /** prompt, rewind: the page's id of the message, given back in its user or
   * queued event. */
  clientId?: string;
  /** prompt, steer_queued: how to deliver while a turn runs. */
  delivery?: Delivery;
  /** permission, answer: the request answered. */
  request?: string;
  /** permission: the optionId chosen. */
  option?: string;
  /** answer: by question id. */
  answers?: Record<string, string[]>;
  /** permission without an option; a question skipped. */
  cancelled?: boolean;
  /** set_config */
  config?: string;
  value?: string;
  /** cancel_queued, steer_queued */
  message?: string;
  /** rename */
  title?: string;
  /** stop_task: BackgroundTask.id to terminate. */
  task?: string;
  /** rewind: target EventType.User seq to rewind to. */
  seq?: number;
  /** rewind: restore file checkpoints (when capabilities.rewindFiles). */
  restoreFiles?: boolean;
  /** compact: optional compaction guidance instructions. */
  instructions?: string;
}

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
  command(m: string, chat: string, cmd: Command): Promise<void>;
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

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** An error of the hub, read from what it sent; undefined for none. */
export function readError(v: unknown): ChatError | undefined {
  if (!isObject(v)) return undefined;
  const code = typeof v.code === 'string' && v.code ? v.code.slice(0, 64) : 'failed';
  const out: ChatError = { code, message: typeof v.message === 'string' ? v.message.slice(0, 2000) : '' };
  if (typeof v.stderr === 'string' && v.stderr) out.stderr = v.stderr.slice(-16_000);
  return out;
}
