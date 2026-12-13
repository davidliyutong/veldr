// What the user does with chats: a new one (in the focused pane's
// directory, else the machine's home, in the permission mode of the
// setting chat.permissionMode), showing one (its pane, else a new tab),
// renaming, closing, archiving, restoring and deleting one, and the menus
// that offer these.
import { createElement, type ComponentType } from 'react';
import {
  Archive,
  ArrowLeftRight,
  Check,
  CirclePower,
  Copy,
  Download,
  FileCode2,
  FileText,
  GitFork,
  Pencil,
  SlidersHorizontal,
  SquareTerminal,
  Trash2,
} from 'lucide-react';
import { create } from 'zustand';
import { actions } from '../../actions';
import { quotedNames } from '../../actions/context';
import { AgentIcon } from '../../components/AgentIcon';
import type { DraftAddition } from '../../conversation/composer/drafts';
import { agentKind, chatAdapter } from '../../conversation/kinds';
import { confirmDialog } from '../../dialog';
import { hasMessage, t, type MessageKey } from '../../i18n';
import type { MenuEntry } from '../../contextMenu';
import { setSetting, useSettings } from '../../settings';
import { useStore } from '../../state/store';
import { terms } from '../../state/terms';
import * as L from '../../workbench/layout';
import { runBatch } from '../../ui/runBatch';
import { zip } from '../../lib/zip';
import { copyWithFeedback, showToast, undoToast } from '../../ui/toast';
import { resolveService, serviceRegistry, WorkspaceEnvService } from '../platform';
import {
  ChatFailure,
  DEFAULT_HANDOFF_MAX_KB,
  HANDOFF_BUDGET_PRESETS,
  chatApi,
  failureText,
  handoffMaxKB,
  permissionMode,
  startModelOptions,
  type NewChatVault,
} from './api';
import { canContinueInTerminal, continueInTerminal } from './handoff';
import { STATE_DELETED, type ChatState, type Options } from './protocol';
import {
  applyStates,
  chatGone,
  chatHandedOverTo,
  chatState,
  chatTitle,
  liveKey,
  loadAgents,
  markHandedOver,
  offeredKinds,
  upsertState,
  useChats,
} from './state';
import { CHAT_PLUGIN, CHAT_VIEW, chatPane, chatRef } from './view';

/** External request to open inline rewind on a specific user turn in a pane. */
export interface RewindRequest {
  pane: string;
  seq: number;
  nonce: number;
}

/** What the chat panes are asked from outside: the pane (machine and view
 * id, `${m}\n${id}`) whose title is to be edited, a turn to rewind to, or
 * the pane whose composer is to take the keyboard once it shows (what was
 * handed to it waits there, Hand to Agent). */
export const useChatUi = create<{ renaming?: string; rewind?: RewindRequest; focusComposer?: string }>(() => ({}));

/** Gives the keyboard to the composer of a chat's pane (view id) once the
 * pane shows its conversation. */
export function requestComposerFocus(m: string, viewId: string) {
  useChatUi.setState({ focusComposer: `${m}\n${viewId}` });
}

let nextRewindNonce = 0;

/** Focuses a chat pane and opens inline rewind confirmation on user turn `seq`. */
export function requestRewind(m: string, viewId: string, seq: number) {
  useChatUi.setState({ rewind: { pane: `${m}\n${viewId}`, seq, nonce: ++nextRewindNonce } });
  actions.focusPane(m, L.viewKey(viewId));
}

/** An agent's name for people. */
export const agentName = (kind: string | undefined): string => agentKind(kind)?.title || kind || t('chat.pane');

const icons = new Map<string, ComponentType<{ className?: string }>>();
const brandIcons = new Map<string, ComponentType<{ className?: string }>>();

/** The crisp colored vector mark of an agent's service (chat panel, menus, headers). */
export function kindIcon(kind: string): ComponentType<{ className?: string }> {
  let icon = icons.get(kind);
  if (!icon) {
    icon = ({ className }) => createElement(AgentIcon, { kind, className });
    icons.set(kind, icon);
  }
  return icon;
}

/** The crisp colored vector mark of an agent's service (tabs, pane headers, composer badge). */
export function brandKindIcon(kind: string): ComponentType<{ className?: string }> {
  let icon = brandIcons.get(kind);
  if (!icon) {
    icon = ({ className }) => createElement(AgentIcon, { kind, className });
    brandIcons.set(kind, icon);
  }
  return icon;
}

/** The new-tab menu's name of a chat with an agent. */
export function newTabTitle(kind: string): MessageKey {
  const k = `chat.newTab.${kind}`;
  return hasMessage(k) ? k : 'chat.newTab';
}

/** A path of a machine as the chat host takes a directory: absolute,
 * without empty, . and .. parts; undefined for what is none. */
export function cleanDir(p: string | undefined): string | undefined {
  if (!p?.startsWith('/') || p.includes('\0')) return undefined;
  const parts: string[] = [];
  for (const part of p.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return `/${parts.join('/')}`;
}

/** The directory a new chat on machine m starts in: the focused pane's
 * (a terminal's, its program's), else its workspace's, else the
 * machine's home. */
export function defaultCwd(m: string): string | undefined {
  const c = actions.focusedContext();
  const home = useStore.getState().machines[m]?.info?.home;
  return cleanDir(c?.m === m ? c.cwd : undefined) ?? cleanDir(home);
}

const toast = (msg: string) => showToast(msg, 'error');

/** Shows a chat: the pane that shows it, else a new tab of it in the
 * workspace of the pane from (the focused pane's by default). Resolves to
 * the pane's key. */
export async function openChat(
  m: string,
  chat: string,
  kind: string,
  from?: string,
  o: { workspace?: string; select?: boolean } = {},
): Promise<string | undefined> {
  const select = o.select !== false;
  // Shown again, an archived chat is taken back (from the Chats panel's
  // archived chats or the earlier sessions), and that is said: it leaves the
  // archived ones.
  const archived = chatState(m, chat);
  if (select && archived?.archived && !useStore.getState().viewOnly)
    void restoreChat(m, chat, { quiet: true }).then((ok) => {
      if (ok) showToast(t('chat.restoredOnOpen', { title: archived.title || agentName(archived.kind) }));
    });
  const pane = chatPane(m, chat);
  if (pane) {
    if (select) actions.focusPane(m, pane);
    return pane;
  }
  const view: { plugin: string; kind: string } & Record<string, unknown> = { plugin: CHAT_PLUGIN, kind: CHAT_VIEW, chat };
  if (chatAdapter(kind)) view.agent = kind;
  return actions.openView(m, view, { from, tab: true, reuse: (v) => chatRef(v).chat === chat, workspace: o.workspace, select });
}

/** Warns the user when workspace env injection for a new chat was skipped or partial. */
export function reportChatVault(vault?: NewChatVault) {
  if (!vault || (!vault.locked && !vault.corrupt && !vault.logFailed && !vault.missing?.length)) return;
  const env = serviceRegistry.peek(WorkspaceEnvService);
  if (env) env.reportInjectionResult(vault);
  else void resolveService(WorkspaceEnvService).then((s) => s?.reportInjectionResult(vault));
}

/** Workspace id to pass on POST /new whenever a workspace is known, so the hub
 * resolves linked vault presets even before the client's vault snapshot loads. */
export function chatWorkspaceFor(m: string, explicit?: string, from?: string): string | undefined {
  if (explicit) return explicit;
  const layout = terms.layout(m);
  if (!layout) return undefined;
  const at = from ? L.locate(layout, from) : null;
  return (at ? layout.workspaces[at.workspace] : L.selectedWorkspace(layout))?.id;
}

/** How long a new chat waits for the machine's cached model list. */
export const MODELS_WAIT_MS = 2000;

/** What a new chat of agent kind on machine m starts with: the permission
 * mode (permissionMode) and the models (startModelOptions), checked against
 * the models the machine's chat host last listed for the kind when it has
 * them at hand (a GET, which starts nothing); undefined for the agent's own. */
export async function startOptions(m: string, kind: string): Promise<Options | undefined> {
  let offered: string[] | undefined;
  try {
    offered = (await chatApi.models(m, kind, AbortSignal.timeout(MODELS_WAIT_MS))).models.map((x) => x.value);
  } catch {
    // No list at hand (no host running, an older host): the adapters check.
  }
  const values = useSettings.getState().values;
  const mode = permissionMode(values, m, kind);
  const o: Options = { ...(mode ? { mode } : {}), ...startModelOptions(values, kind, offered) };
  return Object.keys(o).length > 0 ? o : undefined;
}

/** Makes a chat with an agent on machine m and shows it in a new tab,
 * with what o.draft hands it unsent in its composer (Hand to Agent).
 * Resolves to the pane's key; a failure is said in a toast. */
export async function newChat(
  m: string,
  kind: string,
  o: { cwd?: string; workspace?: string; draft?: DraftAddition } = {},
): Promise<string | undefined> {
  const agent = agentName(kind);
  if (useStore.getState().viewOnly) return void toast(t('conversation.error.forbidden'));
  const cwd = cleanDir(o.cwd) ?? defaultCwd(m);
  if (!cwd) return void toast(t('chat.noDirectory', { agent }));
  const options = await startOptions(m, kind);
  const workspace = chatWorkspaceFor(m, o.workspace);
  let chat;
  let vault: NewChatVault | undefined;
  try {
    const res = await chatApi.createChat(m, {
      kind,
      cwd,
      ...(options ? { options } : {}),
      ...(workspace ? { workspace } : {}),
    });
    chat = res.chat;
    vault = res.vault;
  } catch (e) {
    toast(failureText(e, agent, 'chat.newFailed'));
    // What it can start may have changed.
    void loadAgents(m, { force: true, fresh: true });
    return undefined;
  }
  // Its host serves now: what it can start, unless known.
  void loadAgents(m);
  reportChatVault(vault);
  upsertState(m, chat);
  // Its draft before its pane, which reads it when its composer opens.
  if (o.draft) (await import('../../conversation/composer/drafts')).addToDraft(chat.id, o.draft);
  return openChat(m, chat.id, kind);
}

/** Ends a chat's agent; the chat stays, closed. */
export async function closeChat(m: string, chat: string) {
  try {
    await chatApi.close(m, chat);
  } catch (e) {
    toast(failureText(e, agentName(chatState(m, chat)?.kind), 'chat.closeFailed'));
  }
}

/** How long the archive's toast offers to restore the chat. */
export const ARCHIVE_TOAST_MS = 4000;

/** Archives a chat from the sidebar list: its agent ends and the chat,
 * with its log, is kept apart (the Chats panel's archived chats) until the
 * machine's chat limits remove it. A toast says so and can take it back. */
export async function archiveChat(m: string, chat: string): Promise<boolean> {
  const st = chatState(m, chat);
  const agent = agentName(st?.kind);
  const title = st?.title || agent;
  try {
    await chatApi.archive(m, chat);
  } catch (e) {
    toast(failureText(e, agent, 'chat.archiveFailed'));
    return false;
  }
  const cur = chatState(m, chat);
  if (cur && !cur.archived) applyStates(m, [{ ...cur, archived: true, status: 'idle', unread: undefined }], false);
  undoToast(t('chat.archived', { title }), () => restoreChat(m, chat), { label: t('chat.restore'), ttl: ARCHIVE_TOAST_MS });
  return true;
}

/** A machine's name for people. */
export const machineLabel = (m: string): string => useStore.getState().machines[m]?.label || m;

/** How long restartHost waits for the old host to end before it starts
 * this build's, and how often it looks. */
const HOST_END_MS = 5000;
const HOST_END_EVERY_MS = 250;

/** Restarts machine m's chat host so that one of the hub's build takes
 * its place: the host ends (it refuses while a chat starts, works or
 * waits), ending its idle agents, whose chats resume their sessions at
 * their next message; once it is gone, a host of this build starts. A
 * failure is said in a toast. */
export async function restartHost(m: string): Promise<boolean> {
  const machine = machineLabel(m);
  try {
    await chatApi.stopHost(m);
  } catch (e) {
    const busy = e instanceof ChatFailure && e.code === 'busy';
    toast(busy ? t('chat.host.busy', { machine }) : failureText(e, machine, 'chat.host.restartFailed'));
    return false;
  }
  // The old host ends within its grace; GET agents starts none.
  for (let waited = 0; waited < HOST_END_MS; waited += HOST_END_EVERY_MS) {
    try {
      await chatApi.agents(m);
    } catch (e) {
      if (e instanceof ChatFailure && e.code === 'not_running') break;
    }
    await new Promise((r) => setTimeout(r, HOST_END_EVERY_MS));
  }
  try {
    await chatApi.startAgents(m);
  } catch {
    // The next use starts it.
  }
  // The hub's watch tells the new host's build.
  useChats.setState((s) => ({ hosts: { ...s.hosts, [m]: { version: '', outdated: false } } }));
  showToast(t('chat.host.restarted', { machine }), 'success');
  return true;
}

/** Takes an archived chat back into the Chats panel's list; a failure is
 * said in a toast unless quiet. */
export async function restoreChat(m: string, chat: string, o: { quiet?: boolean } = {}): Promise<boolean> {
  try {
    await chatApi.unarchive(m, chat);
  } catch (e) {
    if (!o.quiet) toast(failureText(e, agentName(chatState(m, chat)?.kind), 'chat.restoreFailed'));
    return false;
  }
  const cur = chatState(m, chat);
  if (cur?.archived) applyStates(m, [{ ...cur, archived: undefined }], false);
  return true;
}

/** Deletes a chat once the user confirmed it; resolves to whether it
 * was. */
export async function deleteChat(m: string, chat: string): Promise<boolean> {
  const st = chatState(m, chat);
  const agent = agentName(st?.kind);
  const ok = await confirmDialog({
    title: t('chat.delete.title'),
    message: t('chat.delete.message', { title: st?.title || agent }),
    confirm: t('chat.delete.confirm'),
    danger: true,
  });
  if (!ok) return false;
  try {
    await chatApi.remove(m, chat);
  } catch (e) {
    toast(failureText(e, agent, 'chat.deleteFailed'));
    return false;
  }
  if (st) applyStates(m, [{ ...st, state: STATE_DELETED }], false);
  return true;
}

// ---- several chats at once (the Chats panel's selection): one call per
// chat, a few at a time; asked once before what cannot be undone, and
// said once after, with how many failed and why the first did. ----

const titleOf = (m: string, chat: string) => {
  const st = chatState(m, chat);
  return st?.title || agentName(st?.kind);
};

/** Runs op on each chat; says the failures in one toast and resolves to
 * the chats it was done on. */
async function eachChat(m: string, chats: readonly string[], op: (chat: string) => Promise<void>, failed: MessageKey): Promise<string[]> {
  const r = await runBatch(chats, op, { concurrency: 3 });
  if (r.failed.length) {
    const first = r.failed[0];
    const error = failureText(first.error, agentName(chatState(m, first.item)?.kind), failed);
    toast(chats.length === 1 ? error : t('ui.batch.failed', { failed: r.failed.length, n: chats.length, error }));
  }
  return r.done;
}

/** Ends the agents of several chats; the chats stay, closed. */
export async function closeChats(m: string, chats: readonly string[]): Promise<string[]> {
  return eachChat(m, chats, (c) => chatApi.close(m, c), 'chat.closeFailed');
}

/** Takes several archived chats back. */
export async function restoreChats(m: string, chats: readonly string[]): Promise<string[]> {
  const done = await eachChat(m, chats, (c) => chatApi.unarchive(m, c), 'chat.restoreFailed');
  const back = done.map((c) => chatState(m, c)).filter((st): st is ChatState => !!st?.archived);
  if (back.length)
    applyStates(
      m,
      back.map((st) => ({ ...st, archived: undefined })),
      false,
    );
  return done;
}

/** Archives several chats: no question (it can be taken back), one toast
 * saying how many, whose action restores them all. */
export async function archiveChats(m: string, chats: readonly string[]): Promise<string[]> {
  if (chats.length === 1) return (await archiveChat(m, chats[0])) ? [...chats] : [];
  const done = await eachChat(m, chats, (c) => chatApi.archive(m, c), 'chat.archiveFailed');
  const now = done.map((c) => chatState(m, c)).filter((st): st is ChatState => !!st && !st.archived);
  if (now.length)
    applyStates(
      m,
      now.map((st) => ({ ...st, archived: true, status: 'idle', unread: undefined })),
      false,
    );
  if (done.length)
    undoToast(t('chat.archivedN', { n: done.length }), () => restoreChats(m, done), { label: t('chat.restoreAll'), ttl: ARCHIVE_TOAST_MS });
  return done;
}

/** Deletes several chats once the user confirmed it, in one question that
 * names them and says what goes; resolves to those deleted. */
export async function deleteChats(m: string, chats: readonly string[]): Promise<string[]> {
  if (!chats.length) return [];
  if (chats.length === 1) return (await deleteChat(m, chats[0])) ? [...chats] : [];
  const ok = await confirmDialog({
    title: t('chat.deleteN.title', { n: chats.length }),
    message: t('chat.deleteN.message', { n: chats.length, names: quotedNames(chats.map((c) => titleOf(m, c))) }),
    confirm: t('chat.deleteN.confirm', { n: chats.length }),
    danger: true,
  });
  if (!ok) return [];
  const done = await eachChat(m, chats, (c) => chatApi.remove(m, c), 'chat.deleteFailed');
  const gone = done.map((c) => chatState(m, c)).filter((st): st is ChatState => !!st);
  if (gone.length)
    applyStates(
      m,
      gone.map((st) => ({ ...st, state: STATE_DELETED })),
      false,
    );
  return done;
}

/** Sets a chat's title; a failure is said in a toast. */
export async function renameChat(m: string, chat: string, title: string) {
  try {
    const { withSource } = await import('./source');
    await withSource(m, chat, (s) => s.rename(title));
  } catch (e) {
    toast(failureText(e, agentName(chatState(m, chat)?.kind), 'chat.renameFailed'));
  }
}

/** Has the pane of a view edit its chat's title (the pane is shown first). */
export function startRename(m: string, viewId: string) {
  useChatUi.setState({ renaming: `${m}\n${viewId}` });
  actions.focusPane(m, L.viewKey(viewId));
}

/** The menu of the agents a new chat on machine m may be with. */
export function kindsMenu(m: string, o: { cwd?: string } = {}): MenuEntry[] {
  void loadAgents(m);
  return offeredKinds(m).map((k) => ({
    label: agentName(k.id),
    icon: createElement(kindIcon(k.id)),
    run: () => void newChat(m, k.id, o),
  }));
}

/** Configured handoff / Markdown export byte budget when non-default, else undefined. */
function customHandoffBytes(explicit?: number): number | undefined {
  if (explicit !== undefined) return explicit;
  const kb = handoffMaxKB(useSettings.getState().values);
  return kb !== DEFAULT_HANDOFF_MAX_KB ? kb * 1024 : undefined;
}

/** Prompts the user before forking a chat whose adapter lacks native fork
 * (falling back to a handoff summary seed). Returns true to proceed. */
export async function confirmLossyFork(m: string, chat: string, kind?: string): Promise<boolean> {
  const live = useChats.getState().live[liveKey(m, chat)];
  const lossy = !!live?.info && !live.info.capabilities?.fork;
  if (!lossy) return true;
  const agent = agentName(kind ?? chatState(m, chat)?.kind);
  return confirmDialog({
    title: t('chat.forkLossyTitle'),
    message: t('chat.forkLossyMessage', { agent }),
    confirm: t('chat.forkLossyConfirm'),
  });
}

/** Forks an existing chat (up to upToSeq, or its end) into a new chat tab. */
export async function forkChat(
  m: string,
  chat: string,
  o: { upToSeq?: number; title?: string; from?: string; maxBytes?: number; workspace?: string } = {},
): Promise<string | undefined> {
  if (useStore.getState().viewOnly) return void toast(t('conversation.error.forbidden'));
  const st = chatState(m, chat);
  const maxBytes = customHandoffBytes(o.maxBytes);
  const workspace = chatWorkspaceFor(m, o.workspace, o.from);
  let forked;
  let vault: NewChatVault | undefined;
  try {
    const res = await chatApi.forkWithVault(m, {
      chat,
      ...(o.upToSeq !== undefined ? { upToSeq: o.upToSeq } : {}),
      ...(o.title ? { title: o.title } : {}),
      ...(maxBytes !== undefined ? { maxBytes } : {}),
      ...(workspace ? { workspace } : {}),
    });
    forked = res.chat;
    vault = res.vault;
  } catch (e) {
    toast(failureText(e, agentName(st?.kind), 'chat.forkFailed'));
    return undefined;
  }
  reportChatVault(vault);
  upsertState(m, forked);
  return openChat(m, forked.id, forked.kind, o.from);
}

/** The longest title a side chat takes from its question. */
const SIDE_TITLE = 80;

/** Side chats that opened without their question (it could not be sent),
 * by their origin: asking again sends it there instead of forking again. */
const unasked = new Map<string, string>();

/** Opens a side chat of a chat (`/btw`): the agent's own fork of its session
 * through the newest finished reply, made while the chat goes on, in a pane
 * split beside `from` (the chat's pane) with question as its first message
 * (none: empty). It takes the selection only while the user is still on
 * `from`: after going elsewhere it opens unselected in the workspace and a
 * toast offers to show it. Throws why it did not open or did not get the
 * question (the caller keeps the draft). */
export async function openSideChat(m: string, chat: string, o: { question?: string; from?: string } = {}): Promise<string | undefined> {
  if (useStore.getState().viewOnly) throw Object.assign(new Error('view only'), { code: 'forbidden' });
  const question = (o.question ?? '').trim();
  const key = liveKey(m, chat);
  const stays = () => {
    const layout = terms.layout(m);
    return useStore.getState().machineId === m && !!layout && (!o.from || L.focusedPane(layout) === o.from);
  };
  let id = unasked.get(key);
  let kind = id ? chatState(m, id)?.kind : undefined;
  if (!id || kind === undefined || !chatPane(m, id)) {
    unasked.delete(key);
    const workspace = chatWorkspaceFor(m, undefined, o.from);
    const title = question.replace(/\s+/g, ' ');
    const res = await chatApi.forkWithVault(m, {
      chat,
      side: true,
      ...(title ? { title: title.length > SIDE_TITLE ? `${title.slice(0, SIDE_TITLE - 1)}…` : title } : {}),
      ...(workspace ? { workspace } : {}),
    });
    reportChatVault(res.vault);
    // The host's answer is a chat of its own; whose side chat it is, the
    // client knows also before the host's states say it.
    upsertState(m, { ...res.chat, sideOf: res.chat.sideOf ?? chat });
    id = res.chat.id;
    kind = res.chat.kind;
    const view: { plugin: string; kind: string } & Record<string, unknown> = { plugin: CHAT_PLUGIN, kind: CHAT_VIEW, chat: id };
    if (chatAdapter(kind)) view.agent = kind;
    const side = id;
    if (stays()) {
      await actions.openView(m, view, {
        from: o.from,
        reuse: (v) => {
          const c = chatRef(v).chat;
          if (c === side) return true;
          if (!c || c === chat) return false;
          const s = chatState(m, c);
          return s?.sideOf === chat && s.state !== 'working' && s.state !== 'waiting' && s.state !== 'starting';
        },
      });
    } else {
      await actions.openView(m, view, { from: o.from, tab: true, workspace, select: false, reuse: (v) => chatRef(v).chat === side });
      showToast(t('chat.sideOpened'), 'info', { label: t('chat.sideShow'), run: () => void openChat(m, side, kind ?? '') });
    }
  }
  if (question) {
    unasked.set(key, id);
    const { withSource } = await import('./source');
    const { newClientId } = await import('../../conversation/composer/drafts');
    await withSource(m, id, (s) => s.send([{ type: 'text', text: question }], newClientId()));
  }
  unasked.delete(key);
  return id;
}

/** A chat's pane went away (closed, or showing another chat): a side chat
 * shown nowhere else ends what it started, its agent and the turn it runs.
 * The chat stays, closed, in the Chats panel, and wakes when it is shown
 * and written to again. */
export function chatPaneClosed(m: string, chat: string) {
  const st = chatState(m, chat);
  if (!st?.sideOf || st.archived || st.stale || st.state === 'closed' || st.state === STATE_DELETED) return;
  if (useStore.getState().viewOnly || chatPane(m, chat)) return;
  void chatApi.close(m, chat).catch(() => {});
}

/** Exports context from a chat and opens a new chat tab with targetKind in the same directory.
 * When `o.handover` is true, stops the source agent, marks the source chat read-only, and
 * supersedes its collaboration session so replies and child agents route to the new chat. */
export async function switchChatAgent(
  m: string,
  chat: string,
  targetKind: string,
  o: { upToSeq?: number; from?: string; maxBytes?: number; workspace?: string; handover?: boolean } = {},
): Promise<string | undefined> {
  if (useStore.getState().viewOnly) return void toast(t('conversation.error.forbidden'));
  const targetName = agentName(targetKind);
  const options = await startOptions(m, targetKind);
  const maxBytes = customHandoffBytes(o.maxBytes);
  const workspace = chatWorkspaceFor(m, o.workspace, o.from);
  let switched;
  let vault: NewChatVault | undefined;
  try {
    const res = await chatApi.switchChatWithVault(m, {
      chat,
      targetKind,
      ...(options ? { options } : {}),
      ...(o.upToSeq !== undefined ? { upToSeq: o.upToSeq } : {}),
      ...(maxBytes !== undefined ? { maxBytes } : {}),
      ...(workspace ? { workspace } : {}),
      ...(o.handover ? { handover: true } : {}),
    });
    switched = res.chat;
    vault = res.vault;
  } catch (e) {
    toast(failureText(e, targetName, 'chat.switchAgentFailed'));
    return undefined;
  }
  if (o.handover) markHandedOver(m, chat, switched.id);
  reportChatVault(vault);
  upsertState(m, switched);
  return openChat(m, switched.id, switched.kind, o.from);
}

/** Submenu entries for configuring the Markdown export & handoff digest budget. */
export function handoffBudgetMenu(): MenuEntry[] {
  const current = handoffMaxKB(useSettings.getState().values);
  const disabled = useStore.getState().viewOnly;
  return HANDOFF_BUDGET_PRESETS.map((kb) => ({
    label: kb === DEFAULT_HANDOFF_MAX_KB ? t('chat.handoff.budgetDefault', { kb }) : `${kb} KB`,
    icon: kb === current ? createElement(Check) : undefined,
    disabled,
    run: () => void setSetting('chat.handoffMaxKB', kb),
  }));
}

/** Menu items for switching a chat to another available agent on machine m,
 * offering both independent Switch and Switch & Handover (when not already
 * handed over), plus handoff options (Continue in Terminal, Handoff Digest Budget). */
export function switchAgentMenu(m: string, chat: string, currentKind: string | undefined, from?: string, view?: L.PluginView): MenuEntry[] {
  void loadAgents(m);
  const st = chatState(m, chat);
  const alreadyHandedOver = !!chatHandedOverTo(useChats.getState(), m, chat);
  const otherKinds = offeredKinds(m).filter((k) => k.id !== currentKind);
  const targets: MenuEntry[] = otherKinds.map((k) => ({
    label: agentName(k.id),
    icon: createElement(brandKindIcon(k.id)),
    run: () => void switchChatAgent(m, chat, k.id, { from }),
  }));
  const handoverItem: MenuEntry[] =
    !alreadyHandedOver && otherKinds.length
      ? [
          {
            label: t('chat.switchAndHandover'),
            hint: t('chat.switchAndHandoverHint'),
            icon: createElement(ArrowLeftRight),
            submenu: otherKinds.map((k) => ({
              label: agentName(k.id),
              icon: createElement(brandKindIcon(k.id)),
              run: () => void switchChatAgent(m, chat, k.id, { from, handover: true }),
            })),
          },
        ]
      : [];
  const extras: MenuEntry[] = [];
  if (!alreadyHandedOver && view && canContinueInTerminal(m, view)) {
    extras.push({
      label: t('chat.continueInTerminal'),
      icon: createElement(SquareTerminal),
      run: () => void continueInTerminal(m, view).catch((e: unknown) => toast(failureText(e, agentName(st?.kind), 'chat.handoffFailed'))),
    });
  }
  if (!targets.length && !handoverItem.length && !extras.length) return [];
  const currentKb = handoffMaxKB(useSettings.getState().values);
  // When the source agent failed/unavailable, place Switch & Handover first.
  const orderedSwitches: MenuEntry[] =
    st?.state === 'failed' && handoverItem.length
      ? [...handoverItem, ...(targets.length ? (['sep', ...targets] as const) : [])]
      : [...targets, ...(handoverItem.length ? (['sep', ...handoverItem] as const) : [])];
  return [
    ...orderedSwitches,
    ...(orderedSwitches.length && extras.length ? (['sep'] as const) : []),
    ...extras,
    'sep',
    {
      label: t('chat.handoff.budget'),
      hint: `${currentKb} KB`,
      icon: createElement(SlidersHorizontal),
      submenu: handoffBudgetMenu(),
    },
  ];
}

/** Builds a clean download filename from a chat's title (or agent) and id. */
export function chatExportFileName(title: string | undefined, kind: string | undefined, chat: string, ext: 'md' | 'json' = 'md'): string {
  const raw = (title || agentName(kind) || 'chat')
    .trim()
    .replace(/[\\/:*?"<>|\x00-\x1f]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 64);
  const stem = raw || 'chat';
  return `${stem}-${chat.slice(0, 8)}.${ext}`;
}

function saveDownload(data: string | Uint8Array<ArrayBuffer>, name: string, mime: string) {
  const url = URL.createObjectURL(new Blob([data], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Exports a chat's conversation as a Markdown file download; a failure is said in a toast. */
export async function exportChatMarkdown(
  m: string,
  chat: string,
  o: { upToSeq?: number; kind?: string; maxBytes?: number } = {},
): Promise<boolean> {
  const kind = o.kind ?? chatState(m, chat)?.kind;
  const title = chatTitle(m, chat);
  const maxBytes = customHandoffBytes(o.maxBytes);
  try {
    const md = await chatApi.exportMarkdown(m, chat, o.upToSeq, maxBytes);
    saveDownload(md, chatExportFileName(title, kind, chat, 'md'), 'text/markdown;charset=utf-8');
    return true;
  } catch (e) {
    toast(failureText(e, agentName(kind), 'chat.exportFailed'));
    return false;
  }
}

/** Exports a chat's lossless raw events and metadata as a JSON file download. */
export async function exportChatJson(m: string, chat: string, o: { upToSeq?: number; kind?: string } = {}): Promise<boolean> {
  const kind = o.kind ?? chatState(m, chat)?.kind;
  const title = chatTitle(m, chat);
  try {
    const data = await chatApi.exportJson(m, chat, o.upToSeq);
    saveDownload(JSON.stringify(data, null, 2) + '\n', chatExportFileName(title, kind, chat, 'json'), 'application/json;charset=utf-8');
    return true;
  } catch (e) {
    toast(failureText(e, agentName(kind), 'chat.exportFailed'));
    return false;
  }
}

/** Exports several chats as one zip download, each as it would download
 * alone; the chats that could not be exported are said once, and the
 * others are still saved. Resolves to those in the archive. */
export async function exportChats(m: string, chats: readonly string[], format: 'md' | 'json'): Promise<string[]> {
  if (!chats.length) return [];
  const maxBytes = customHandoffBytes();
  const files = new Map<string, { name: string; data: string }>();
  const done = await eachChat(
    m,
    chats,
    async (c) => {
      const st = chatState(m, c);
      const name = chatExportFileName(chatTitle(m, c), st?.kind, c, format);
      const data =
        format === 'md'
          ? await chatApi.exportMarkdown(m, c, undefined, maxBytes)
          : JSON.stringify(await chatApi.exportJson(m, c), null, 2) + '\n';
      files.set(c, { name, data });
    },
    'chat.exportFailed',
  );
  if (!done.length) return [];
  // In the list's order, whatever order the answers came in.
  const entries = chats.flatMap((c) => files.get(c) ?? []);
  const day = new Date().toISOString().slice(0, 10);
  saveDownload(zip(entries), `chats-${day}-${format}.zip`, 'application/zip');
  return done;
}

/** The entries of the Export action of several chats. */
export function exportChatsMenu(m: string, chats: readonly string[]): MenuEntry[] {
  return [
    { label: t('chat.export.markdown'), icon: createElement(FileText), run: () => void exportChats(m, chats, 'md') },
    { label: t('chat.export.json'), icon: createElement(FileCode2), run: () => void exportChats(m, chats, 'json') },
  ];
}

/** Dropdown entries for the Export action (Markdown, Raw JSON, and Digest Budget). */
export function exportChatMenu(m: string, chat: string, o: { upToSeq?: number; kind?: string } = {}): MenuEntry[] {
  const currentKb = handoffMaxKB(useSettings.getState().values);
  return [
    {
      label: t('chat.export.markdown'),
      hint: `${currentKb} KB`,
      icon: createElement(FileText),
      run: () => void exportChatMarkdown(m, chat, o),
    },
    {
      label: t('chat.export.json'),
      icon: createElement(FileCode2),
      run: () => void exportChatJson(m, chat, o),
    },
    'sep',
    {
      label: t('chat.handoff.budget'),
      hint: `${currentKb} KB`,
      icon: createElement(SlidersHorizontal),
      submenu: handoffBudgetMenu(),
    },
  ];
}

/** What a chat pane's header and tab menus start with. */
export function chatMenu(m: string, view: L.PluginView): MenuEntry[] {
  const ref = chatRef(view);
  const chat = ref.chat;
  if (!chat) return [];
  const st = chatState(m, chat);
  const kind = ref.agent ?? st?.kind;
  if (useStore.getState().viewOnly) {
    if (chatGone(useChats.getState(), m, chat)) return [];
    return [{ label: t('chat.export'), icon: createElement(Download), submenu: exportChatMenu(m, chat, { kind }) }];
  }
  const from = L.viewKey(view.id);
  const working = st?.state === 'working' || st?.state === 'waiting' || st?.state === 'starting';
  const out: MenuEntry[] = [
    { label: t('chat.rename'), icon: createElement(Pencil), run: () => startRename(m, view.id) },
    {
      label: t('chat.fork'),
      icon: createElement(GitFork),
      disabled: working,
      run: () => {
        void confirmLossyFork(m, chat, kind).then((ok) => {
          if (ok) void forkChat(m, chat, { from });
        });
      },
    },
  ];
  const alreadyHandedOver = !!chatHandedOverTo(useChats.getState(), m, chat);
  const others = switchAgentMenu(m, chat, kind, from);
  if (others.length) out.push({ label: t('chat.switchAgent'), icon: createElement(ArrowLeftRight), disabled: working, submenu: others });
  out.push({ label: t('chat.export'), icon: createElement(Download), submenu: exportChatMenu(m, chat, { kind }) });
  if (!alreadyHandedOver && canContinueInTerminal(m, view))
    out.push({
      label: t('chat.continueInTerminal'),
      icon: createElement(SquareTerminal),
      run: () => void continueInTerminal(m, view).catch((e: unknown) => toast(failureText(e, agentName(st?.kind), 'chat.handoffFailed'))),
    });
  // Ids to point an agent or a terminal at this chat and its session.
  out.push('sep', { label: t('chat.copyId'), icon: createElement(Copy), run: () => void copyWithFeedback(chat) });
  if (st?.sessionId)
    out.push({ label: t('chat.copySessionId'), icon: createElement(Copy), run: () => void copyWithFeedback(st.sessionId) });
  out.push('sep');
  // Ending what runs: held while a turn runs (docs/features/52-ui-components.md,
  // the guards), at once when the agent is idle.
  const agent = agentName(kind);
  const ends = working ? t('chat.stopHold', { agent }) : undefined;
  if (st?.state !== 'closed')
    out.push({ label: t('chat.close'), icon: createElement(CirclePower), hold: ends, run: () => void closeChat(m, chat) });
  if (st && !st.archived)
    out.push({ label: t('chat.archive'), icon: createElement(Archive), hold: ends, run: () => void archiveChat(m, chat) });
  out.push({
    label: t('chat.delete'),
    icon: createElement(Trash2),
    danger: true,
    run: () =>
      void deleteChat(m, chat).then((done) => {
        if (done) void actions.closePane(m, from);
      }),
  });
  return out;
}
