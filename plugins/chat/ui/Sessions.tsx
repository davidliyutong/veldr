import { isDomException } from '@workspace/client-core/window';
// The agents' earlier sessions of a directory, each of which can be opened
// as a chat (an import: imports.ts importSession), for the
// chat panel. The directory is the panel's, else the focused pane's of the
// machine (a terminal's current directory), else its workspace's, else
// the machine's home. For each chat kind the machine's chat host can start
// now, its sessions of that directory, newest first, a page at a time
// (Show More); a row opens with a click, Enter or its action, and a
// session that is already a chat's shows that chat (an archived one is
// restored; one deleted or removed since the listing, as the page's
// chats tell, is no chat's any more and opens anew). They are read again
// when the directory changes and with Refresh. Listing them may run the
// agent (Codex, ACP agents). The panel's filter narrows them by title.
import { useProviders } from '@host/providers';
import { Archive, Copy, Eye, EyeOff, MessageSquareShare, MessagesSquare, RefreshCw, SquareTerminal } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type JSX, type MouseEvent } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { resumeInTerminal } from './agentTerminal';
import { openMenu, type MenuEntry } from '@workspace/ui/contextMenu';
import { AgentIcon } from '@workspace/session-views/components/AgentIcon';
import { Section } from '@host/tree';
import { relativeTime } from '@workspace/session-views/conversation/format';
import { agentKind, resumeArgv, resumeCommand } from '@workspace/client-core/agents';
import { locale, t } from '@host/i18n';
import { onAgentActivity, shortPath } from '@host/machine';
import { useMinuteClock } from '@workspace/ui/scheduler';
import { useSettings } from '@host/settings';
import { useStore } from '@host/windowState';
import { resolveMachineTarget, useMachineDirectory } from '@host/panelScope';
import { useTerms } from '@host/terminals';
import { copyWithFeedback, ErrorState, IconButton, List, ListRow, LoadingState, Tooltip, undoToast } from '@workspace/ui';
import * as L from '@host/layout';
import { CHAT_PROVIDERS, ChatFailure, chatApi, isChatProviderEnabled, reasonText } from './api';
import { chatAgents, chatSessions, importSession, MAX_SESSIONS, type PastSession } from './imports';
import { captureChatWrite, chatGone, useChats } from './state';

/** Maximum concurrent session-list requests fired at once from the panel. */
const MAX_SESSION_CONCURRENCY = 3;

const isAbortError = (e: unknown): boolean => isDomException(e, 'AbortError');

/** Maps session-listing failures cleanly: probe overload (probe_busy, or busy
 * from an older host) never displays the turn-busy message. */
function sessionErrorText(e: unknown): string {
  if (e instanceof ChatFailure && (e.code === 'probe_busy' || e.code === 'busy')) {
    return t('chat.reason.probe_busy');
  }
  return reasonText(e);
}

export interface PastSessionsProps {
  m: string;
  /** The directory whose sessions are listed; the focused terminal's when absent. */
  cwd?: string;
  /** Only the sessions whose title holds it (lower case). */
  filter?: string;
}

/** The directory of machine m's focused pane (or recent pane / selected
 * workspace), via the shared platform target resolver. */
export function focusedDirectory(m: string): string | undefined {
  const r = resolveMachineTarget(useTerms.getState().machines[m], m, undefined, 'any');
  return r.focusedDir ?? r.recentDir;
}

/** The absolute directory whose sessions are listed: dir with "~" as the
 * home directory, else home. */
export function listedDirectory(dir: string | undefined, home: string | undefined): string | undefined {
  const h = home?.startsWith('/') ? home : undefined;
  let d = dir;
  if (d === '~' || d?.startsWith('~/')) d = h ? h + d.slice(1) : undefined;
  return d?.startsWith('/') ? L.normFolder(d) : h && L.normFolder(h);
}

/** A kind's sessions as far as they were read. */
interface KindList {
  sessions: PastSession[];
  /** The cursor of the next page. */
  next?: string;
  loading: boolean;
  error?: string;
  /** The hub keeps hidden sessions (hubs of earlier releases do not). */
  hides?: boolean;
}

/** Newest first; those without a time after the others, in the order the
 * machine gave them. */
const newestFirst = (list: PastSession[]): PastSession[] =>
  list
    .map((s, i) => ({ s, i }))
    .sort((a, b) => (b.s.updated ?? -Infinity) - (a.s.updated ?? -Infinity) || a.i - b.i)
    .map((x) => x.s);

/** Sessions with those of more, each once, at most MAX_SESSIONS. */
function merged(list: PastSession[], more: PastSession[]): PastSession[] {
  const seen = new Set(list.map((s) => s.sessionId));
  return newestFirst([...list, ...more.filter((s) => !seen.has(s.sessionId))]).slice(0, MAX_SESSIONS);
}

export function PastSessions(props: PastSessionsProps): JSX.Element | null {
  const { m } = props;
  const target = useStore((s) => {
    const machine = s.machines[m];
    return s.connected && machine?.status === 'ready' ? JSON.stringify([m, machine.kind, machine.target]) : undefined;
  });
  return target ? <SessionLists key={target} {...props} /> : null;
}

function SessionLists({ m, cwd, filter }: PastSessionsProps): JSX.Element | null {
  const focused = useMachineDirectory(m, { paneKinds: 'any', enabled: cwd === undefined });
  const home = useStore((s) => s.machines[m]?.info?.home);
  const registryRev = useProviders((s) => `${s.loaded}:${s.rev}`);
  const providerSig =
    useSettings((s) => CHAT_PROVIDERS.map((k) => (isChatProviderEnabled(s.values, k) ? '1' : '0')).join('')) + registryRev;
  const dir = listedDirectory(cwd ?? focused, home);
  const [kinds, setKinds] = useState<string[] | undefined>(undefined);
  const [lists, setLists] = useState<Record<string, KindList>>({});
  const [version, setVersion] = useState(0);
  const [opening, setOpening] = useState<string | undefined>(undefined);
  // What the lists are of: an answer for another is dropped.
  const generation = useRef(0);
  // Set when the user explicitly clicks Refresh so the next agents + sessions
  // load bypasses the hub cache.
  const forceRefresh = useRef(false);
  // Active abort controllers for "Show More" pagination calls so directory
  // switches or unmount abort in-flight probes cleanly.
  const moreAborts = useRef(new Set<AbortController>());
  // The chats the sessions are listed with, as the page's chats are now:
  // gone (deleted, or removed by the machine's limits), archived or there.
  const listedIds = Object.values(lists).flatMap((l) => l.sessions.flatMap((s) => (s.chat ? [s.chat] : [])));
  const chats = useChats(
    useShallow((st) =>
      Object.fromEntries(
        listedIds.map((id) => [id, chatGone(st, m, id) ? 'gone' : st.states[m]?.[id]?.archived ? 'archived' : 'chat'] as const),
      ),
    ),
  );
  const chatOf = (s: PastSession): string | undefined => (s.chat && chats[s.chat] !== 'gone' ? s.chat : undefined);
  const archivedChat = (chat: string | undefined) => !!chat && chats[chat] === 'archived';

  useEffect(() => {
    let gone = false;
    const ac = new AbortController();
    const refresh = forceRefresh.current;
    setKinds(undefined);
    chatAgents(m, { refresh, signal: ac.signal }).then(
      (k) => !gone && setKinds(k),
      (e) => {
        if (gone || isAbortError(e)) return;
        forceRefresh.current = false;
        setKinds([]);
      },
    );
    return () => {
      gone = true;
      ac.abort();
    };
  }, [m, version, providerSig]);

  // Refresh reads the kinds again, whose answer reads the lists. Requests are
  // bounded to MAX_SESSION_CONCURRENCY workers and aborted on directory change
  // or unmount so stale probes never pile up on the machine.
  useEffect(() => {
    const gen = ++generation.current;
    for (const c of moreAborts.current) c.abort();
    moreAborts.current.clear();
    if (!kinds || !dir) {
      if (!dir) forceRefresh.current = false;
      setLists({});
      return;
    }
    const refresh = forceRefresh.current;
    forceRefresh.current = false;
    if (kinds.length === 0) {
      setLists({});
      return;
    }
    const ac = new AbortController();
    setLists(Object.fromEntries(kinds.map((k) => [k, { sessions: [], loading: true }])));
    let cursorIdx = 0;
    const worker = async () => {
      while (cursorIdx < kinds.length && !ac.signal.aborted && generation.current === gen) {
        const kind = kinds[cursorIdx++];
        const set = (l: KindList) => !ac.signal.aborted && generation.current === gen && setLists((all) => ({ ...all, [kind]: l }));
        try {
          const page = await chatSessions(m, kind, dir, undefined, { refresh, signal: ac.signal });
          set({ sessions: newestFirst(page.sessions), next: page.next, loading: false, hides: page.hides });
        } catch (e) {
          if (ac.signal.aborted || isAbortError(e)) return;
          set({ sessions: [], loading: false, error: sessionErrorText(e) });
        }
      }
    };
    const count = Math.min(MAX_SESSION_CONCURRENCY, kinds.length);
    for (let i = 0; i < count; i++) void worker();
    return () => {
      ac.abort();
      for (const c of moreAborts.current) c.abort();
      moreAborts.current.clear();
    };
  }, [m, dir, kinds]);

  const more = useCallback(
    (kind: string) => {
      const list = lists[kind];
      if (!dir || !list?.next || list.loading) return;
      const gen = generation.current;
      const ac = new AbortController();
      moreAborts.current.add(ac);
      const set = (f: (l: KindList) => KindList) =>
        generation.current === gen && setLists((all) => (all[kind] ? { ...all, [kind]: f(all[kind]) } : all));
      set((l) => ({ ...l, loading: true }));
      chatSessions(m, kind, dir, list.next, { signal: ac.signal })
        .then(
          (page) => {
            if (ac.signal.aborted) return;
            set((l) => ({ ...l, sessions: merged(l.sessions, page.sessions), next: page.next, loading: false }));
          },
          (e) => {
            if (ac.signal.aborted || isAbortError(e)) return;
            set((l) => ({ ...l, loading: false, error: sessionErrorText(e) }));
          },
        )
        .finally(() => {
          moreAborts.current.delete(ac);
        });
    },
    [m, dir, lists],
  );

  const open = useCallback(
    async (kind: string, s: PastSession) => {
      const listed = s.chat && !chatGone(useChats.getState(), m, s.chat) ? s.chat : undefined;
      if (opening || !captureChatWrite(m)()) return;
      const gen = generation.current;
      setOpening(s.sessionId);
      try {
        const chat = await importSession(m, { kind, session: s.sessionId, cwd: s.cwd, chat: listed });
        // The session is that chat's from now on.
        if (generation.current === gen && chat && chat !== s.chat)
          setLists((all) => {
            const l = all[kind];
            return l
              ? { ...all, [kind]: { ...l, sessions: l.sessions.map((x) => (x.sessionId === s.sessionId ? { ...x, chat } : x)) } }
              : all;
          });
      } finally {
        setOpening(undefined);
      }
    },
    [m, opening],
  );

  // Refresh historical session lists automatically when an agent turn finishes on machine m.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = onAgentActivity((am, ev) => {
      if (am !== m || (ev.agent_status !== 'done' && ev.agent_status !== 'blocked')) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        forceRefresh.current = true;
        setVersion((v) => v + 1);
      }, 500);
    });
    return () => {
      off();
      clearTimeout(timer);
    };
  }, [m]);

  // Hides a session from this user's list, or shows it again: at once,
  // with Undo; the agent's own files stay as they are.
  const setHidden = useCallback(
    async (kind: string, s: PastSession, hidden: boolean) => {
      const current = captureChatWrite(m);
      if (!current()) return;
      const gen = generation.current;
      try {
        await chatApi.hideSession(m, kind, s.sessionId, hidden);
      } catch (e) {
        if (!current()) return;
        useStore.getState().toast(reasonText(e), undefined, undefined, 'error');
        return;
      }
      if (!current()) return;
      if (generation.current === gen)
        setLists((all) => {
          const l = all[kind];
          if (!l) return all;
          const sessions = l.sessions.map((x) => (x.sessionId === s.sessionId ? { ...x, hidden: hidden || undefined } : x));
          return { ...all, [kind]: { ...l, sessions } };
        });
      if (hidden) undoToast(t('chat.sessions.hiddenOne'), () => current() && setHidden(kind, s, false));
    },
    [m],
  );
  const [showHidden, setShowHidden] = useState(false);

  // Read again, past the hub's cache.
  const refresh = () => {
    forceRefresh.current = true;
    setVersion((v) => v + 1);
  };

  const hasSessions = (kinds ?? []).some((k) => (lists[k]?.sessions.length ?? 0) > 0);
  useMinuteClock(hasSessions);

  if (!dir || (kinds && !kinds.length)) return null;
  // What a kind lists: its hidden sessions only while they are shown, and
  // those the filter takes.
  const titleOf = (s: PastSession) => s.title || t('chat.sessions.untitled', { id: s.sessionId.slice(0, 8) });
  const visible = (k: string) =>
    lists[k].sessions.filter((s) => (showHidden || !s.hidden) && (!filter || titleOf(s).toLocaleLowerCase().includes(filter)));
  const hiddenCount = (kinds ?? []).reduce((n, k) => n + (lists[k]?.sessions.filter((s) => s.hidden).length ?? 0), 0);
  const shown = (kinds ?? []).filter((k) => lists[k] && (visible(k).length || lists[k].error || lists[k].next));
  const loading = !kinds || kinds.some((k) => lists[k]?.loading && !lists[k].sessions.length);
  const total = shown.reduce((n, k) => n + visible(k).length, 0);
  // Filtered to nothing: the panel says no chat matches.
  if (filter && !loading && !total) return null;
  const now = Date.now();
  return (
    <Section
      id="chat.sessions"
      title={t('chat.sessions.title')}
      count={total || undefined}
      className="agent-sessions"
      actions={<IconButton icon={RefreshCw} label={t('chat.sessions.refresh')} onPress={refresh} />}
    >
      <Tooltip content={t('chat.sessions.dir', { dir })}>
        <div className="agent-sessions-dir ellipsis">
          <bdi>{shortPath(dir, home)}</bdi>
        </div>
      </Tooltip>
      {shown.map((kind) => {
        const list = lists[kind];
        const title = agentKind(kind)?.title ?? kind;
        return (
          <div key={kind} className="agent-sessions-kind">
            <div className="agent-sessions-kind-title">
              <AgentIcon kind={kind} />
              <span>{title}</span>
            </div>
            <List flush label={title}>
              {visible(kind).map((s) => {
                const label = titleOf(s);
                const when = s.updated ? relativeTime(s.updated / 1000, now, locale) : undefined;
                const chat = chatOf(s);
                const archived = archivedChat(chat);
                const action = archived ? t('chat.restore') : chat ? t('chat.sessions.showChat') : t('chat.sessions.open');
                const disabled = !!opening;
                const note = archived ? t('chat.sessions.archived') : chat ? t('chat.sessions.inChat') : undefined;
                // The row's menu (Orca's session history rows): open it as a
                // chat, resume it in a terminal, copy its id or the command
                // that resumes it.
                const menu = (e: MouseEvent) => {
                  const current = captureChatWrite(m);
                  const guard = (action: () => unknown) => () => {
                    if (current()) void action();
                  };
                  const entries: MenuEntry[] = [{ label: action, icon: <MessagesSquare />, disabled, run: guard(() => open(kind, s)) }];
                  if (!chat && resumeArgv(kind, s.sessionId))
                    entries.push({
                      label: t('chat.sessions.resumeInTerminal'),
                      icon: <SquareTerminal />,
                      run: guard(() =>
                        resumeInTerminal(m, kind, s.sessionId, { cwd: dir }).catch((err: unknown) => {
                          if (current()) useStore.getState().toast(reasonText(err), undefined, undefined, 'error');
                        }),
                      ),
                    });
                  if (list.hides)
                    entries.push({
                      label: s.hidden ? t('chat.sessions.unhide') : t('chat.sessions.hide'),
                      icon: s.hidden ? <Eye /> : <EyeOff />,
                      run: guard(() => setHidden(kind, s, !s.hidden)),
                    });
                  entries.push('sep', { label: t('chat.copySessionId'), icon: <Copy />, run: () => void copyWithFeedback(s.sessionId) });
                  const command = resumeCommand(kind, s.sessionId);
                  if (command)
                    entries.push({ label: t('chat.sessions.copyResume'), icon: <Copy />, run: () => void copyWithFeedback(command) });
                  openMenu(e, entries);
                };
                return (
                  <ListRow
                    key={s.sessionId}
                    data-session={s.sessionId}
                    data-hidden={s.hidden ? '' : undefined}
                    onContextMenu={menu}
                    data-opening={opening === s.sessionId ? '' : undefined}
                    hoverActions
                    icon={archived ? <Archive /> : <AgentIcon kind={kind} />}
                    title={label}
                    meta={[when, note].filter(Boolean).join(' · ') || undefined}
                    onOpen={() => void open(kind, s)}
                    openProps={{
                      disabled,
                      'aria-busy': opening === s.sessionId,
                      title: [label, s.sessionId, s.updated ? new Date(s.updated).toLocaleString() : ''].filter(Boolean).join('\n'),
                    }}
                    actions={
                      <IconButton
                        icon={archived ? Archive : chat ? MessagesSquare : MessageSquareShare}
                        label={action}
                        disabledReason={disabled ? 'running' : undefined}
                        onPress={() => void open(kind, s)}
                      />
                    }
                  />
                );
              })}
            </List>
            {list.error && (
              <div className="agent-sessions-error" data-kind={kind}>
                <ErrorState onRetry={refresh}>{t('chat.sessions.failed', { error: list.error })}</ErrorState>
              </div>
            )}
            {list.next && list.sessions.length < MAX_SESSIONS && (
              <button type="button" className="btn sm agent-sessions-more" disabled={list.loading} onClick={() => more(kind)}>
                {t('chat.sessions.more')}
              </button>
            )}
          </div>
        );
      })}
      {loading ? (
        <LoadingState>{t('chat.sessions.loading')}</LoadingState>
      ) : (
        !shown.length && <div className="agent-sessions-note">{t('chat.sessions.none')}</div>
      )}
      {hiddenCount > 0 && (
        <button type="button" className="btn sm agent-sessions-more" aria-pressed={showHidden} onClick={() => setShowHidden((v) => !v)}>
          {showHidden ? <EyeOff /> : <Eye />}
          <span>{t(showHidden ? 'chat.sessions.hideHidden' : 'chat.sessions.showHidden', { n: hiddenCount })}</span>
        </button>
      )}
    </Section>
  );
}
