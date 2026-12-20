// The page's WebSocket, GET /api/p/chat/ws: one per page, for the chats of
// every machine (a browser opens at most six HTTP/1.1 connections to an
// origin). Messages are JSON text frames, each one of the messages below;
// packages/conversation/src/wire.ts mirrors them.
//
// The page subscribes to a chat with attach under an id of its own (sub):
// the hub answers attached with the chat and the lowest stored sequence
// number, then event for each event of the chat after from (stored ones,
// then live ones as they come), until the page sends detach or the hub
// sends detached (the machine left, the chat was deleted, the feature was
// turned off). Each subscription is a connection of its own to the
// machine's chat host, which fans the chat's events out. A page has at most
// MAX_SUBS subscriptions, MAX_SUBS_PER_MACHINE of one machine. The page
// sends a chat's commands with command under an id of its own (id), on a
// subscription of that chat it has, answered by ack with that id, exactly
// once, also when the subscription ends first; a chatproto Command's own id
// is the hub's. On reconnect the page applies state events newer than the
// snapshot from GET /api/p/chat/states.
import { z } from '../../../backend/shared/vendor/zod.ts';
import * as chat from '../../../backend/shared/contracts/chatproto.ts';

import { COMMAND_OPS as pageCommands, HubCode, INBOUND_OPS } from '../../../backend/shared/contracts/chat.ts';
export { HubCode, INBOUND_OPS };
export {
  MAX_CLIENT_MESSAGE,
  MAX_SUBS,
  MAX_SUBS_PER_MACHINE,
  MAX_PAGE_ID,
  DATA_STATES,
  type StatesData,
  type StatesSnapshot,
} from '../../../backend/shared/contracts/chat.ts';

export const COMMAND_OPS: ReadonlySet<string> = new Set(pageCommands);

// A member a message leaves out or sends as null is its empty value.
const str = z
  .string()
  .nullish()
  .transform((v) => v ?? '');
const uint = z
  .number()
  .int()
  .nonnegative()
  .nullish()
  .transform((v) => v ?? 0);
const flag = z
  .boolean()
  .nullish()
  .transform((v) => v ?? false);

/** A command as a page sends it: the members of chatproto's Command, of
 * their types; others are dropped. */
const command = z.object({
  op: str,
  id: str,
  content: z.array(z.unknown()).nullish(),
  clientId: str,
  request: str,
  option: str,
  answers: z.record(z.string(), z.array(z.string()).nullable()).nullish(),
  cancelled: flag,
  config: str,
  value: str,
  message: str,
  delivery: str,
  title: str,
  task: str,
  seq: uint,
  restoreFiles: flag,
  instructions: str,
});
export type PageCommand = z.output<typeof command>;

/** A message of the page; one whose members are not of their types is
 * ignored. */
export const clientMessage = z.object({
  op: str,
  /** The page's id of a subscription (attach, detach). */
  sub: str,
  /** The page's id of a command (command). */
  id: str,
  /** The machine of the chat (attach, command). */
  m: str,
  /** The chat (attach, command). */
  chat: str,
  /** The last sequence number of the chat the page has: the stored events
   * after it are sent (attach). */
  from: uint,
  /** Cold attach window size (tail / around); clamped by the hub and host. */
  tail: uint,
  /** Cold attach center sequence number for bidirectional local windowing. */
  around: uint,
  /** The command (command). */
  cmd: command.nullish(),
});
export type ClientMessage = z.output<typeof clientMessage>;

/** The command line the hub writes to the chat host for a page's
 * command, under the hub's id: chatproto's members in their order, those
 * that are empty left out. */
export function commandLine(c: PageCommand, id: string, managed?: chat.ManagedConfigState): string {
  return chat.line({
    op: c.op,
    id,
    ...(c.content?.length ? { content: c.content } : {}),
    ...(c.clientId ? { clientId: c.clientId } : {}),
    ...(c.request ? { request: c.request } : {}),
    ...(c.option ? { option: c.option } : {}),
    ...(c.answers != null && (c.op === chat.CommandOp.Answer || Object.keys(c.answers).length > 0) ? { answers: c.answers } : {}),
    ...(c.cancelled ? { cancelled: true } : {}),
    ...(c.config ? { config: c.config } : {}),
    ...(c.value ? { value: c.value } : {}),
    ...(c.message ? { message: c.message } : {}),
    ...(c.delivery ? { delivery: c.delivery } : {}),
    ...(c.title ? { title: c.title } : {}),
    ...(c.task ? { task: c.task } : {}),
    ...(c.seq ? { seq: c.seq } : {}),
    ...(c.restoreFiles ? { restoreFiles: true } : {}),
    ...(c.instructions ? { instructions: c.instructions } : {}),
    ...(managed ? { managed } : {}),
  });
}

/** The messages of the hub. */
export const T = {
  /** Answers attach: the chat as it is, and the lowest sequence number
   * still stored. */
  Attached: 'attached',
  /** An event of the chat (ev). */
  Event: 'event',
  /** The subscription ended (error). */
  Detached: 'detached',
  /** Answers the page's command id; error when it was refused. */
  Ack: 'ack',
} as const;

export interface AttachedWindow {
  replayFrom?: number;
  replayTo?: number;
  hasLater?: boolean;
  /** The queued events of messages still waiting from before the window
   * (chatproto Response.queued), as the host stored them. */
  queued?: readonly unknown[];
}

export const attached = (sub: string, c: unknown, first: number, win?: AttachedWindow): string =>
  JSON.stringify({
    t: T.Attached,
    sub,
    ...(c ? { chat: c } : {}),
    ...(first ? { first } : {}),
    ...(win?.replayFrom ? { replayFrom: win.replayFrom } : {}),
    ...(win?.replayTo ? { replayTo: win.replayTo } : {}),
    ...(win?.hasLater ? { hasLater: true } : {}),
    ...(win?.queued?.length ? { queued: win.queued } : {}),
  });
export const detached = (sub: string, error: chat.ChatError): string => JSON.stringify({ t: T.Detached, sub, error });
export const ack = (id: string, error?: chat.ChatError): string => JSON.stringify({ t: T.Ack, id, ...(error ? { error } : {}) });
/** The start of an event's message of subscription sub, which the host's
 * line follows as it is, and then "}". */
export const eventPrefix = (sub: string): string => `{"t":"event","sub":${JSON.stringify(sub)},"ev":`;

/** What the hub reads of a chat's state from the host (Op.Watch). */
export const chatState = z.object({
  id: str,
  kind: str,
  title: str,
  cwd: str,
  state: str,
  status: str,
  updated: str,
  seq: uint,
  seen: uint,
  unread: flag,
  stale: flag,
  sessionId: str,
  archived: flag,
  sideOf: str,
  workspaceId: str,
  managedVersion: str,
});

/** A chat's state with chatproto's members in their order, those that are
 * empty left out (chatproto's stateOf). */
export function stateOf(s: z.output<typeof chatState> | chat.ChatState): chat.ChatState {
  return {
    id: s.id,
    kind: s.kind,
    title: s.title,
    cwd: s.cwd,
    state: s.state,
    status: s.status,
    updated: s.updated,
    seq: s.seq,
    ...(s.seen ? { seen: s.seen } : {}),
    ...(s.unread ? { unread: true } : {}),
    ...(s.stale ? { stale: true } : {}),
    sessionId: s.sessionId,
    ...(s.archived ? { archived: true } : {}),
    ...(s.sideOf ? { sideOf: s.sideOf } : {}),
    ...(s.workspaceId ? { workspaceId: s.workspaceId } : {}),
    ...(s.managedVersion ? { managedVersion: s.managedVersion } : {}),
  };
}

export const chatPage = {
  path: '/api/p/chat/ws',
  inboundOps: [...INBOUND_OPS].sort(),
  commandOps: [...COMMAND_OPS].sort(),
  inboundFields: Object.keys(clientMessage.shape).sort(),
  outboundTypes: Object.values(T).sort(),
  stateFields: Object.keys(chatState.shape).sort(),
  errorCodes: [...new Set([...Object.values(HubCode), ...Object.values(chat.Code)])].sort(),
} as const;
