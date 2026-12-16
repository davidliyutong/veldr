// The chats as agents that take what is handed to them (Hand to Agent and
// the context basket, docs/features/07-agent-native-workflow.md): what is
// handed joins the chat's draft (conversation/composer/drafts.ts
// addToDraft), its files as the composer's file chips, and the chat is
// shown with it unsent. Listed: the chats of connected machines that are
// in panes, then those whose agent is at work without one, the latest
// first; archived, closed and gone chats are not. New Chat starts a chat
// with each agent the machine offers, in the objects' folder, the context
// its first draft.
import type { AgentTargetsDef, HandContext, HandTarget } from '@host/contributions';
import type { DraftAddition } from '@workspace/conversation/drafts';
import { t } from '@host/i18n';
import { relativePosix } from '@host/paths';
import { useStore } from '@host/windowState';
import { captureWrite } from '@host/writeContext';
import { agentName, kindIcon, newChat, openChat, requestComposerFocus } from './ops';
import { STATE_DELETED, type ChatState } from '@workspace/conversation/wire';
import { chatCwd, chatGone, chatTitle, loadAgents, offeredKinds, useChats } from './state';
import { chatPane } from './view';

/** The states of a chat whose agent no longer runs: listed only while a
 * pane shows it. */
const ENDED: ReadonlySet<string> = new Set(['closed', 'failed', STATE_DELETED]);

/** The draft of a context: its files named from the chat's folder, as the
 * composer's file picker names them. */
function draftOf(ctx: HandContext, cwd: string | undefined): DraftAddition {
  return {
    text: ctx.text,
    files: ctx.files.map((f) => ({ path: f.path, label: cwd ? relativePosix(cwd, f.path) : f.path, ...(f.isDir ? { isDir: true } : {}) })),
  };
}

/** Gives the keyboard to the composer of the chat's pane (its key,
 * view:<id>), where the context waits. */
function show(m: string, pane: string | undefined) {
  if (pane?.startsWith('view:')) requestComposerFocus(m, pane.slice('view:'.length));
}

function destination(m: string, c: ChatState) {
  if (c.archived || chatGone(useChats.getState(), m, c.id)) return;
  if (chatPane(m, c.id)) return 'shown';
  if (!ENDED.has(c.state)) return 'working';
}

function target(m: string, c: ChatState): HandTarget {
  const writable = captureWrite(m);
  const current = () => {
    const chat = useChats.getState().states[m]?.[c.id];
    return writable() && !!chat && chat.kind === c.kind && !!destination(m, chat);
  };
  const agent = agentName(c.kind);
  const title = chatTitle(m, c.id) || agent;
  const cwd = chatCwd(m, c.id);
  return {
    id: `${m}\n${c.id}`,
    m,
    label: title === agent ? agent : `${title} · ${agent}`,
    ...(cwd ? { detail: cwd } : {}),
    icon: kindIcon(c.kind),
    current,
    async take(ctx, valid = current) {
      const { addToDraft } = await import('@workspace/conversation/drafts');
      if (!current() || !valid()) throw new Error(t('chat.handoff.gone'));
      addToDraft(c.id, draftOf(ctx, chatCwd(m, c.id)));
      if (!current()) return;
      const pane = await openChat(m, c.id, c.kind);
      if (current()) show(m, pane);
    },
  };
}

export const chatHandTargets: AgentTargetsDef = {
  list() {
    const s = useChats.getState();
    const st = useStore.getState();
    const shown: { t: HandTarget; at: string }[] = [];
    const working: { t: HandTarget; at: string }[] = [];
    for (const m of st.order) {
      if (st.machines[m]?.status !== 'ready') continue;
      for (const c of Object.values(s.states[m] ?? {})) {
        const where = destination(m, c);
        if (!where) continue;
        (where === 'shown' ? shown : working).push({ t: target(m, c), at: c.updated });
      }
    }
    const latest = (a: { at: string }, b: { at: string }) => b.at.localeCompare(a.at);
    return [...shown.sort(latest), ...working.sort(latest)].map((x) => x.t);
  },
  start(m, dir) {
    void loadAgents(m);
    return offeredKinds(m).map((k): HandTarget => ({
      id: `new:${m}\n${k.id}`,
      m,
      label: agentName(k.id),
      ...(dir ? { detail: dir } : {}),
      icon: kindIcon(k.id),
      async take(ctx, current) {
        const pane = await newChat(m, k.id, { cwd: dir, draft: draftOf(ctx, dir), current });
        // newChat said why in a toast: no other.
        if (!pane) throw new Error('');
        show(m, pane);
      },
    }));
  },
};
