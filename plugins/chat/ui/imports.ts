// @state chat-import | Machine and agent session | session ownership or machine change | look up an existing chat after an uncertain create | release only the matching pending request | Chat host session list
// @state-input write-context | A stale response cannot open a pane or update the chat list
// @state-input plugin-activation | Retiring the chat plugin invalidates pending imports
// An agent's session opened as a chat, which the machine's chat host
// resumes and whose earlier conversation it brings into the chat (an
// import): from the chat panel's list of a directory's sessions
// (Sessions.tsx) and from the header of a terminal whose agent ran it (the
// agents plugin's ContinueInChat.tsx). What a machine answers is read by
// api.ts, member by member.
//
// Two processes never write one session: a session that a terminal's
// agent runs (its record's agent_session) is not imported, and the toast
// that says so names that terminal and shows it; the chat host refuses
// such a session too (in_terminal). Nor do two chats have one session: a
// session that is already a chat's (the listing says so, or the
// machine's chats the page knows have it: one handed off to a terminal,
// say) shows that chat, whose next prompt resumes the session with what
// it did meanwhile; the host refuses a second chat of a session, and the
// page then reads the machine's list of its chats to show the one that
// has it.
import { actions, terminalPlace } from '@host/workspace';
import { sessionTerminal } from './agentTerminal';
import { sharesTerminalSessions } from '@workspace/client-core/agents';
import { t } from '@host/i18n';
import { useSettings } from '@host/settings';
import { useStore } from '@host/windowState';
import type { ChatImportApi } from '@host/services';
import { ChatFailure, chatApi, isChatProviderEnabled, reasonText } from './api';
import { chatWorkspaceFor, openChat, reportChatVault } from './ops';
import type { ChatState, Session } from '@workspace/conversation/wire';
import { captureChatWrite, chatGone, discoverAgents, upsertState, useChats } from './state';

/** The most sessions of a kind kept from all the pages of its list. */
export const MAX_SESSIONS = 1000;

/** The chat kinds the chat host of machine m can start now, in the order
 * it answered: those it says are available and that are a kind this page
 * knows the chat adapter of. Start a host when none serves. */
export async function chatAgents(m: string, o?: { refresh?: boolean; signal?: AbortSignal }): Promise<string[]> {
  const list = await discoverAgents(m, { fresh: o?.refresh, start: true }, o?.signal);
  if (!list) return [];
  const values = useSettings.getState().values;
  const out: string[] = [];
  for (const a of list)
    if (a.available && sharesTerminalSessions(a.kind) && isChatProviderEnabled(values, a.kind) && !out.includes(a.kind)) out.push(a.kind);
  return out;
}

/** A session an agent kept for a directory, as the page lists it. */
export interface PastSession {
  sessionId: string;
  cwd: string;
  title?: string;
  /** Milliseconds since the epoch. */
  updated?: number;
  /** The chat that has it. */
  chat?: string;
  /** The user hid it from their list. */
  hidden?: boolean;
}

function pastSession(s: Session, cwd: string): PastSession {
  const out: PastSession = { sessionId: s.sessionId, cwd: s.cwd || cwd };
  if (s.title) out.title = s.title;
  const updated = s.updatedAt ? Date.parse(s.updatedAt) : NaN;
  if (Number.isFinite(updated) && updated > 0) out.updated = updated;
  if (s.chat) out.chat = s.chat;
  if (s.hidden) out.hidden = true;
  return out;
}

/** A page of the sessions the agent of kind kept for the directory cwd on
 * machine m, from cursor (the page before's next); next is undefined on
 * the last page. A session without an absolute directory is the listed
 * one's. Listing them may run the agent. */
export async function chatSessions(
  m: string,
  kind: string,
  cwd: string,
  cursor?: string,
  o?: { refresh?: boolean; signal?: AbortSignal },
): Promise<{ sessions: PastSession[]; next?: string; hides: boolean }> {
  const page = await chatApi.sessions(m, kind, cwd, cursor, o);
  const sessions = page.sessions.map((s) => pastSession(s, cwd));
  return page.nextCursor ? { sessions, next: page.nextCursor, hides: page.hides } : { sessions, hides: page.hides };
}

/** Imports under way, by machine and session: a second ask while one is
 * on its way does nothing. */
const importing = new Map<string, () => boolean>();

/** What an import opens: the session of an agent's kind and the directory
 * it ran in, and the chat that has it already, if any. */
export interface ImportTarget {
  kind: string;
  session: string;
  cwd: string;
  chat?: string;
}

/** The chat of machine m that has the session of an agent's kind, as the
 * page knows the machine's chats (the one updated last); undefined for
 * none. */
export function sessionChat(m: string, kind: string, session: string): string | undefined {
  const st = useChats.getState();
  let found: ChatState | undefined;
  for (const c of Object.values(st.states[m] ?? {}))
    if (c.sessionId === session && c.kind === kind && !chatGone(st, m, c.id) && (!found || c.updated > found.updated)) found = c;
  return found?.id;
}

/** The chat of machine m that has the session of an agent's kind, from
 * the machine's own list of its chats (one the page does not know of
 * yet); undefined for none, or when the list cannot be read. */
async function listedSessionChat(m: string, kind: string, session: string): Promise<ChatState | undefined> {
  try {
    // The latest first.
    return (await chatApi.chats(m)).find((c) => c.sessionId === session && c.kind === kind);
  } catch {
    return undefined;
  }
}

/** Opens an agent's session as a chat of machine m and shows the chat
 * (openChat, from from): the chat that has it already (target.chat, else
 * sessionChat), else a new one the host resumes the
 * session in and imports its conversation into. Refused, with a toast that
 * says why, while a terminal's agent runs the session (the toast names it
 * and shows it); nothing for a kind without chats.
 * The chat panel's sessions (Sessions.tsx) and Continue in Chat in a
 * terminal's header (the agents plugin) both open sessions so. Resolves
 * to the chat's id, undefined when there is none (a failure is said in a
 * toast). */
export async function importSession(m: string, target: ImportTarget, from?: string): Promise<string | undefined> {
  const { kind, session, cwd } = target;
  const s = useStore.getState();
  if (!sharesTerminalSessions(kind) || !session) return undefined;
  // The chat a listing named may be gone since (deleted, or removed by the
  // machine's chat limits): the session is opened anew then.
  const listed = target.chat && !chatGone(useChats.getState(), m, target.chat) ? target.chat : undefined;
  const known = listed ?? sessionChat(m, kind, session);
  if (known) {
    await openChat(m, known, kind, from);
    return known;
  }
  const current = captureChatWrite(m);
  if (!current()) return undefined;
  const busy = sessionTerminal(m, kind, session);
  if (busy) {
    const place = terminalPlace(m, busy);
    s.toast(
      place ? t('chat.import.inTerminal', { place }) : t('chat.import.inTerminalElsewhere'),
      { label: t('chat.import.show'), run: () => actions.focusPane(m, busy) },
      undefined,
      'warning',
    );
    return undefined;
  }
  const key = `${m}\n${session}`;
  if (importing.get(key)?.() || !cwd.startsWith('/')) return undefined;
  importing.set(key, current);
  try {
    const workspace = chatWorkspaceFor(m, undefined, from);
    const { chat, vault } = await chatApi.createChat(m, {
      kind,
      cwd,
      resume: session,
      import: true,
      ...(workspace ? { workspace } : {}),
    });
    if (!current()) return;
    reportChatVault(vault);
    upsertState(m, chat);
    await openChat(m, chat.id, kind, from);
    return chat.id;
  } catch (e) {
    if (!current()) return;
    const inTerminal = e instanceof ChatFailure && e.code === 'in_terminal';
    // A chat the page does not know of yet may have the session: the host
    // refuses a second one.
    const other = inTerminal ? undefined : await listedSessionChat(m, kind, session);
    if (!current()) return;
    if (other) {
      upsertState(m, other);
      await openChat(m, other.id, kind, from);
      return other.id;
    }
    s.toast(
      inTerminal ? t('chat.import.inTerminalElsewhere') : t('chat.import.failed', { error: reasonText(e) }),
      undefined,
      undefined,
      inTerminal ? 'warning' : 'error',
    );
    return undefined;
  } finally {
    if (importing.get(key) === current) importing.delete(key);
  }
}

export const chatImportApi: ChatImportApi = {
  importSession,
};
