// Chat map lifecycle management: loading persisted chats on startup, creating
// new chats, closing, archiving/unarchiving, deleting, and forgetting chats.
import type { ChatSpec } from '../../../../../backend/shared/agents/kinds.ts';
import * as chat from '../../../../../backend/shared/proto/chatproto/index.ts';
import type { Adapter, Session } from '../../adapter.ts';
import { SESSION_ID, now, perr, type Chat } from '../chat.ts';
import { AGENT_TITLE_RUNES, clip } from '../events.ts';
import { emptyCapabilities, timeOf, type Journal, type Row } from '../journal.ts';
import type { Request } from '../requests.ts';
import { admitMode, refusal, startOptions, validateEnv } from './runtime.ts';

/** Narrow Host surface required by chat-map lifecycle operations. */
export interface ChatsHost {
  readonly journal: Journal;
  readonly stopping: boolean;
  readonly chats: Map<string, Chat>;
  readonly states: Map<string, chat.ChatState>;
  settings(): chat.ClampedHostSettings;
  spec(kind: string | undefined): { spec: ChatSpec; adapter: Adapter } | chat.ChatError;
  checkCwd(cwd: string | undefined): Promise<chat.ChatError | undefined>;
  inTerminal(kind: string, cwd: string, session: string): Promise<chat.ChatError | null>;
  forgetAdapterState?(kind: string, id: string): Promise<void>;
  prepareChatConfig(r: Row, fromJournal: boolean): void;
  createChat(r: Row, restoreClientIDs: boolean, env?: Record<string, string>, managed?: chat.ManagedConfigState): Chat;
  enqueueNewTurn<T>(fn: () => Promise<T>): Promise<T>;
  roomForChat(): Promise<chat.ChatError | undefined>;
  endSession(sess: Session | null, wait: boolean): Promise<void>;
  broadcast(st: chat.ChatState): void;
  track(p: Promise<unknown>): void;
  pokeQuiet(): void;
  enforceSoon(): void;
  logf(line: string): void;
}

/** Looks up a chat by validated chat id. */
export function lookupChat(chats: Map<string, Chat>, id: string | undefined): Chat | undefined {
  if (!id || !chat.validChatID(id)) return undefined;
  return chats.get(id);
}

/** The chat of a kind that owns session, "" for none. */
export function chatOfSession(chats: Map<string, Chat>, kind: string, session: string): string {
  for (const c of chats.values()) if (c.r.chat.kind === kind && c.r.chat.sessionId === session && !c.deleted) return c.id;
  return '';
}

/** Reads the journal's chats on startup and recovers any whose agent ran when
 * the last host ended. */
export async function loadJournalChats(h: ChatsHost): Promise<void> {
  for (const r of await h.journal.loadChats()) {
    h.prepareChatConfig(r, true);
    const c = h.createChat(r, true);
    c.first = r.first === 0 ? r.chat.seq + 1 : r.first;
    h.chats.set(r.chat.id, c);
    switch (r.chat.state) {
      case chat.State.Starting:
      case chat.State.Idle:
      case chat.State.Working:
      case chat.State.Waiting:
        await c.recover();
        break;
      default:
        c.rest = r.chat.state;
    }
    const st = chat.stateOf(c.snapshot());
    c.setLastState(st);
    h.states.set(r.chat.id, st);
  }
}

/** Makes a chat and starts its agent; the answer does not wait for that. */
export async function newChatOp(h: ChatsHost, req: Request): Promise<chat.Response> {
  const found = h.spec(req.kind);
  if ('code' in found) return { error: found };
  if (req.collab && found.spec.collaboration === false) return refusal(chat.Code.Unsupported, 'collaboration unavailable');
  const bad = await h.checkCwd(req.cwd);
  if (bad) return { error: bad };
  const resume = req.resume ?? '';
  if (resume && found.spec.privateSessions) return refusal(chat.Code.Unsupported, 'private chat sessions');
  if (resume !== '' && !SESSION_ID.test(resume)) return refusal(chat.Code.BadRequest, 'resume is no session id');
  if (req.import && resume === '') return refusal(chat.Code.BadRequest, 'import needs a session to resume');
  const opts = startOptions(req.options);
  if (!opts) return refusal(chat.Code.BadRequest, 'options out of their bounds');
  if (!admitMode(found.spec, req.kind!, opts, h.settings()))
    return refusal(chat.Code.NotAllowed, 'the requested full access policy is not allowed');
  const env = validateEnv(req.env);
  if (env === null) return refusal(chat.Code.BadRequest, 'env: valid environment variable names and string values');
  if (h.stopping) return refusal(chat.Code.Ended, 'the host stops');
  if (resume !== '') {
    const e = await h.inTerminal(req.kind!, req.cwd!, resume);
    if (e) return { error: e };
  }
  return h.enqueueNewTurn(() => newChatTurn(h, req, resume, opts, env));
}

async function newChatTurn(
  h: ChatsHost,
  req: Request,
  resume: string,
  opts: chat.Options,
  env?: Record<string, string>,
): Promise<chat.Response> {
  if (resume !== '') {
    const other = chatOfSession(h.chats, req.kind!, resume);
    if (other) return refusal(chat.Code.BadRequest, `chat ${other} has the session`);
  }
  const room = await h.roomForChat();
  if (room) return { error: room };
  if (h.stopping) return refusal(chat.Code.Ended, 'the host stops');
  const t = timeOf(now());
  // A title given (a nickname) is kept as a rename is.
  const title = typeof req.title === 'string' ? clip(req.title, AGENT_TITLE_RUNES).trim() : '';
  const workspaceId =
    typeof req.workspaceId === 'string' && req.workspaceId.trim() !== '' && Buffer.byteLength(req.workspaceId) <= 128
      ? req.workspaceId.trim()
      : '';
  // A session taken up is the chat's from the start; one made for it is
  // fresh until it had a turn.
  const r: Row = {
    chat: {
      id: chat.newChatID(),
      kind: req.kind!,
      title,
      cwd: req.cwd!,
      sessionId: resume,
      state: chat.State.Starting,
      status: chat.Status.Idle,
      created: t,
      updated: t,
      seq: 0,
      seen: 0,
      ...(workspaceId ? { workspaceId } : {}),
      capabilities: emptyCapabilities(),
    },
    turnEnd: 0,
    options: opts,
    historyAfter: '',
    bytes: 0,
    fresh: resume === '',
    renamed: title !== '',
    untrustedTold: false,
    ...(req.collab ? { collab: true } : {}),
  };
  h.prepareChatConfig(r, false);
  try {
    await h.journal.insertChat(r);
  } catch (e) {
    h.logf(`new chat: ${(e as Error).message}`);
    return refusal(chat.Code.Failed, 'the journal did not take the chat');
  }
  const c = h.createChat(r, false, env, req.managed);
  c.first = 1;
  h.chats.set(r.chat.id, c);
  const st = c.beginStart();
  const view = c.snapshot();
  c.notify();
  h.pokeQuiet();
  h.track(c.importAndLaunch(st, resume, !!req.import));
  return { ok: true, chat: view };
}

/** Ends a chat's agent and keeps the chat, closed. */
export async function closeChatOp(h: ChatsHost, id: string | undefined): Promise<chat.Response> {
  const c = lookupChat(h.chats, id);
  if (!c || c.deleted) return refusal(chat.Code.UnknownChat, 'no such chat');
  if (c.r.chat.state !== chat.State.Closed || !c.r.chat.closed) c.r.chat.closed = timeOf(now());
  const sess = c.stopAgent(chat.State.Closed, undefined, perr(chat.Code.Ended, 'the chat was closed'));
  c.save();
  await h.endSession(sess, true);
  return { ok: true };
}

/** Lets a chat collaborate from now on (chat.Op.Collab): kept by the
 * journal, so that its agent gets the collaboration MCP server at each
 * start. An agent that runs, or starts, is started again at once, its
 * session taken up again (as revokeFull does), so that it has the server
 * now; the turn it ran ends. One that does not run gets it at its next
 * start. */
export async function collabChatOp(h: ChatsHost, req: Request): Promise<chat.Response> {
  const c = lookupChat(h.chats, req.chat);
  if (!c || c.deleted) return refusal(chat.Code.UnknownChat, 'no such chat');
  const r = c.r;
  const found = h.spec(r.chat.kind);
  if ('code' in found) return { error: found };
  if (found.spec.collaboration === false) return refusal(chat.Code.Unsupported, 'collaboration unavailable');
  let wsChanged = false;
  if (typeof req.workspaceId === 'string' && req.workspaceId.trim() !== '' && !r.chat.workspaceId) {
    r.chat.workspaceId = req.workspaceId.trim().slice(0, 128);
    wsChanged = true;
  }
  if (r.collab) {
    c.save();
    if (wsChanged) c.notify();
    return { ok: true, chat: c.snapshot(), restarted: false };
  }
  r.collab = true;
  const live = c.r.chat.state !== chat.State.Closed && c.r.chat.state !== chat.State.Sleeping && c.r.chat.state !== chat.State.Failed;
  if (!live || h.stopping) {
    c.save();
    if (wsChanged) c.notify();
    return { ok: true, chat: c.snapshot(), restarted: false };
  }
  const sess = c.stopAgent(chat.State.Sleeping, undefined, perr(chat.Code.Ended, 'its agent starts again to collaborate'));
  c.setManaged(req.managed);
  c.save();
  await h.endSession(sess, true);
  if (!c.deleted && !h.stopping) {
    c.setManaged(req.managed);
    const st = c.beginStart();
    h.track(c.launch(st, r.fresh ? '' : r.chat.sessionId));
  }
  c.notify();
  return { ok: true, chat: c.snapshot(), restarted: true };
}

/** Archives a chat (on) or takes it back. Archiving ends its agent and keeps
 * it closed, what it ended with seen; bounds remove archived chats first. */
export async function archiveChatOp(h: ChatsHost, id: string | undefined, on: boolean): Promise<chat.Response> {
  const c = lookupChat(h.chats, id);
  if (!c || c.deleted) return refusal(chat.Code.UnknownChat, 'no such chat');
  if (!on) {
    if (c.r.chat.archived) {
      delete c.r.chat.archived;
      c.save();
      c.notify();
    }
    return { ok: true };
  }
  if (c.r.chat.state !== chat.State.Closed || !c.r.chat.closed) c.r.chat.closed = timeOf(now());
  const sess = c.stopAgent(chat.State.Closed, undefined, perr(chat.Code.Ended, 'the chat was archived'));
  c.r.chat.archived ??= timeOf(now());
  // Put away: nothing of it waits for the user.
  c.r.chat.seen = c.madeSeq();
  c.save();
  c.notify();
  await h.endSession(sess, true);
  return { ok: true };
}

/** Forgets a chat and its log, its agent ended first. */
export async function deleteChatOp(h: ChatsHost, id: string | undefined): Promise<chat.Response> {
  const c = lookupChat(h.chats, id);
  if (!c || c.deleted) return refusal(chat.Code.UnknownChat, 'no such chat');
  const sess = c.stopAgent(chat.State.Closed, undefined, perr(chat.Code.Ended, 'the chat was deleted'));
  // From here on no prompt starts its agent again.
  c.deleted = true;
  await h.endSession(sess, true);
  try {
    await forgetChat(h, c);
  } catch (e) {
    h.logf(`chat ${c.id}: delete: ${(e as Error).message}`);
    return refusal(chat.Code.Failed, 'the journal did not delete the chat');
  }
  h.enforceSoon();
  return { ok: true };
}

/** Removes a chat: from the host, its agent ended and its attached connections
 * closed, then from the journal. */
export async function forgetChat(h: ChatsHost, c: Chat): Promise<void> {
  if (h.chats.get(c.id) === c) h.chats.delete(c.id);
  c.deleted = true;
  const sess = c.stopAgent(chat.State.Closed);
  for (const s of c.subs) s.finish();
  c.subs.clear();
  if (c.infoTimer) clearTimeout(c.infoTimer);
  if (c.idleTimer) clearTimeout(c.idleTimer);
  const st = chat.stateOf(c.snapshot());
  st.state = chat.State.Deleted;
  st.status = chat.Status.Idle;
  void h.endSession(sess, false);
  h.broadcast(st);
  h.pokeQuiet();
  await h.journal.deleteChat(c.id);
  try {
    await h.forgetAdapterState?.(c.r.chat.kind, c.id);
  } catch (e) {
    h.logf(`chat ${c.id}: removing private state: ${(e as Error).message}`);
  }
}
