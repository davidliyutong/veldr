// Hook keeping what the phone shows of a Hub in step with it, and only that:
//   - connecting (and on refresh), the chats' states (`chat/states`), the
//     machines and, for each ready machine, its layout document, read with
//     the machine's terminals once (the terminal channel's snapshot) and not
//     followed further: the home list's workspaces, chats and agents. Every
//     read of a machine's terminals follows it passively: the Hub starts no
//     terminal core for it, and a machine where none runs has no session
//     open (`no_core`, the store's coreless);
//   - the machine of the terminal page shown is followed (`terminal.watch`:
//     its terminals' events) until the user leaves the page; the page's
//     attach alone has its terminal core brought up;
//   - a machine's whole chat list only for the menu's chats not open
//     (loadMachineChats);
//   - a terminal's stream is its page's (TerminalScreen, the terminal's view);
//   - a machine's layout again, at most once every STALE_LAYOUT_MS, when the
//     Hub's events tell of a session the phone does not know there (a
//     terminal agent's or a chat's: one opened in a pane, layoutStale), and
//     every machine's when the page comes back to the front after a while
//     (refreshLayouts), at once for one whose terminal agents an earlier
//     Hub said were gone without saying they left (unconfirmedMachines); no
//     machine is followed for it.
// A chat's events are its page's (ChatPage, the chat's source). Read again, a
// status that changed from the one the phone knew to blocked or done is told
// as the live events tell theirs: the phone missed it.
import { useCallback, useEffect, useRef, type MutableRefObject } from 'react';
import {
  normalizeAgentStatus,
  parseChatState,
  parseChatStatesSnapshot,
  parseHubLayout,
  type AgentStatus,
  type HubChatState,
  type HubMachineState,
} from '../model/workspaces.ts';
import { NO_CORE, type MobileOpsClient } from '../ops/index.ts';
import { useMobileStore, type MobileAppState } from '../state/mobileStore.ts';
import { errorText } from '../ui/errorText.ts';
import type { PendingApprovalProbe } from './approvalProbe.ts';
import { basePage } from './nav.ts';
import { navigate } from './navigation.ts';
import { noteAgentStatus, type AgentTransitionInput } from './opsEvents.ts';

/** How syncAllHubData reads a Hub: `false` from scratch (another Hub, or the
 * first time), `true` again (a refresh), `'resume'` again after the session
 * dropped. Read again, a status that changed from the one the phone knew to
 * blocked or done is told as the live events tell theirs: the phone missed it. */
export type HubSyncMode = boolean | 'resume';

/** A machine's layout is read again at most this often for the events that
 * tell of a session it may hold. */
export const STALE_LAYOUT_MS = 3000;
/** Coming back to the front reads the layouts again when they were read
 * this long ago or longer. */
export const FOREGROUND_REFRESH_MS = 15_000;

export interface UseHubSyncDeps {
  readonly opsRef: MutableRefObject<MobileOpsClient | null>;
  readonly syncedMachinesRef: MutableRefObject<Set<string>>;
  readonly initialSyncDoneRef: MutableRefObject<boolean>;
  readonly knownAgentStatusRef: MutableRefObject<Map<string, AgentStatus>>;
  readonly approvalProbe: PendingApprovalProbe;
  /** The machine whose terminals the phone follows (terminal.watch). */
  readonly watchedMachineRef: MutableRefObject<string | null>;
  readonly syncMachineRef: MutableRefObject<(machineId: string) => void>;
  /** Reads a machine's layout again soon (layoutStale). */
  readonly layoutStaleRef: MutableRefObject<(machineId: string) => void>;
  /** Reads every ready machine's layout again, unless that was done lately. */
  readonly refreshLayoutsRef: MutableRefObject<() => void>;
  /** The machines whose terminal agents are kept unconfirmed (opsEvents.ts):
   * read again at the next chance, whenever they were read last. */
  readonly unconfirmedMachinesRef: MutableRefObject<Set<string>>;
  readonly notifyTransitionRef: MutableRefObject<(input: AgentTransitionInput) => void>;
  readonly setQueueError: (err: string | null) => void;
}

/** The terminal page shown, under whatever layer is over it. */
function shownTerminal(s: Pick<MobileAppState, 'nav'>): { readonly machineId: string; readonly terminal: string } | null {
  const p = basePage(s.nav);
  return p.page === 'terminal' ? p : null;
}

const ignore = (run: () => { readonly promise: Promise<unknown> }): void => {
  try {
    void run().promise.catch(() => {});
  } catch {
    // a full queue: what it asked is asked again with the next read
  }
};

export function useHubSync({
  opsRef,
  syncedMachinesRef,
  initialSyncDoneRef,
  knownAgentStatusRef,
  approvalProbe,
  watchedMachineRef,
  syncMachineRef,
  layoutStaleRef,
  refreshLayoutsRef,
  unconfirmedMachinesRef,
  notifyTransitionRef,
  setQueueError,
}: UseHubSyncDeps) {
  const setSyncing = useMobileStore((s) => s.setSyncing);
  const setSyncError = useMobileStore((s) => s.setSyncError);
  const setMachines = useMobileStore((s) => s.setMachines);
  const setMachineLayout = useMobileStore((s) => s.setMachineLayout);
  const setMachineCore = useMobileStore((s) => s.setMachineCore);
  const setAllChatStates = useMobileStore((s) => s.setAllChatStates);
  const applyMachineChatStates = useMobileStore((s) => s.applyMachineChatStates);
  const setLiveBanner = useMobileStore((s) => s.setLiveBanner);
  /** When each machine's layout was read last. */
  const readAtRef = useRef(new Map<string, number>());
  const connectionStatus = useMobileStore((s) => s.connectionStatus);
  const watched = useMobileStore((s) => shownTerminal(s)?.machineId ?? null);

  /** Records the chats' states read from the Hub: their statuses (a change
   * the phone missed told), and the permission a chat that waits asks. */
  const noteChats = useCallback(
    (machineId: string, states: readonly HubChatState[]) => {
      const deps = { initialSyncDoneRef, knownAgentStatusRef, notifyTransitionRef };
      for (const st of states) {
        if (st.state === 'deleted' || st.archived) continue;
        const status = normalizeAgentStatus(st.status, st.state, st.unread);
        noteAgentStatus(deps, `chat:${machineId}:${st.id}`, status, {
          source: 'chat',
          machineId,
          chatId: st.id,
          agent: st.kind,
          title: st.title,
        });
        if (status === 'blocked') approvalProbe.probe(machineId, st.id, st.seq);
      }
    },
    [initialSyncDoneRef, knownAgentStatusRef, notifyTransitionRef, approvalProbe],
  );

  // Reads a ready machine's layout: its terminals come with it (the
  // channel's snapshot); a machine the user is not among is not followed
  // further.
  const syncMachine = useCallback(
    (machineId: string, force = false) => {
      const ops = opsRef.current;
      if (!ops?.connected) return;
      if (!force && syncedMachinesRef.current.has(machineId)) return;
      syncedMachinesRef.current.add(machineId);
      readAtRef.current.set(machineId, Date.now());
      // Its terminals' records come anew with the read.
      unconfirmedMachinesRef.current.delete(machineId);
      let read;
      try {
        read = ops.getLayout(machineId).promise;
      } catch {
        syncedMachinesRef.current.delete(machineId);
        return;
      }
      void read
        .then((reply) => {
          if (reply.ok) {
            setMachineCore(machineId, true);
            setMachineLayout(machineId, parseHubLayout(reply.result));
            setSyncError(null);
          } else if (reply.error === NO_CORE) {
            // No terminal core runs there, and the read started none: no
            // session is open on the machine.
            setMachineCore(machineId, false);
            setMachineLayout(machineId, []);
          } else if (opsRef.current === ops && ops.connected) {
            setSyncError(errorText(reply.error));
          }
        })
        .catch((err: unknown) => {
          if (opsRef.current === ops && ops.connected) setSyncError(errorText(err));
        })
        .finally(() => {
          if (watchedMachineRef.current !== machineId && opsRef.current === ops && ops.connected) {
            ignore(() => ops.unwatchTerminals(machineId));
          }
        });
    },
    [opsRef, syncedMachinesRef, watchedMachineRef, setMachineLayout, setMachineCore, setSyncError, readAtRef, unconfirmedMachinesRef],
  );

  useEffect(() => {
    syncMachineRef.current = (m) => syncMachine(m, false);
  }, [syncMachine, syncMachineRef]);

  // The reads to come of layouts told stale.
  const staleTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const timers = staleTimersRef.current;
    return () => {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    };
  }, []);

  useEffect(() => {
    const read = (m: string) => syncMachine(m, true);
    layoutStaleRef.current = (m) => {
      const timers = staleTimersRef.current;
      if (timers.has(m)) return;
      const wait = Math.max(0, (readAtRef.current.get(m) ?? 0) + STALE_LAYOUT_MS - Date.now());
      timers.set(
        m,
        setTimeout(() => {
          timers.delete(m);
          if (opsRef.current?.connected) read(m);
        }, wait),
      );
    };
    refreshLayoutsRef.current = () => {
      if (!opsRef.current?.connected) return;
      for (const machine of useMobileStore.getState().machines) {
        if (machine.status !== 'ready') continue;
        const unconfirmed = unconfirmedMachinesRef.current.has(machine.id);
        if (unconfirmed || Date.now() - (readAtRef.current.get(machine.id) ?? 0) >= FOREGROUND_REFRESH_MS) read(machine.id);
      }
    };
  }, [syncMachine, opsRef, layoutStaleRef, refreshLayoutsRef, unconfirmedMachinesRef]);

  const syncAllHubData = useCallback(
    async (mode: HubSyncMode = false) => {
      const ops = opsRef.current;
      if (!ops?.connected) return;
      syncedMachinesRef.current.clear();
      if (mode === false) {
        initialSyncDoneRef.current = false;
        knownAgentStatusRef.current.clear();
        unconfirmedMachinesRef.current.clear();
        approvalProbe.reset();
      }
      setSyncing(true);
      setSyncError(null);
      try {
        let machinesErr: unknown = null;
        let inboxErr: unknown = null;
        const [, machinesReply, inboxReply] = await Promise.all([
          ops.subscribeInbox().promise.catch(() => null),
          ops.listMachines().promise.catch((err: unknown) => {
            machinesErr = err;
            return null;
          }),
          ops.listInbox().promise.catch((err: unknown) => {
            inboxErr = err;
            return null;
          }),
        ]);

        if (inboxReply?.ok) {
          const snapshot = parseChatStatesSnapshot(inboxReply.result);
          setAllChatStates(snapshot);
          for (const [mId, byId] of Object.entries(snapshot)) noteChats(mId, Object.values(byId));
        } else if (opsRef.current === ops && ops.connected) {
          setSyncError(errorText(inboxReply ? inboxReply.error : inboxErr));
        }

        if (machinesReply?.ok && Array.isArray(machinesReply.result)) {
          const list = machinesReply.result as HubMachineState[];
          setMachines(list);
          for (const m of list) {
            if (m.status === 'ready') syncMachine(m.id, true);
          }
        } else if (opsRef.current === ops && ops.connected) {
          setSyncError(errorText(machinesReply ? machinesReply.error : machinesErr));
        }
        // The machine the user is among is followed again on a new session.
        const m = watchedMachineRef.current;
        if (m) ignore(() => ops.watchTerminals(m));
      } finally {
        setSyncing(false);
        // A first read: let its snapshot messages settle before the live
        // transition alerts go on. Read again, they stay on.
        if (!initialSyncDoneRef.current) {
          setTimeout(() => {
            initialSyncDoneRef.current = true;
          }, 1_000);
        }
      }
    },
    [
      opsRef,
      syncedMachinesRef,
      initialSyncDoneRef,
      knownAgentStatusRef,
      unconfirmedMachinesRef,
      approvalProbe,
      watchedMachineRef,
      noteChats,
      setSyncing,
      setSyncError,
      setAllChatStates,
      setMachines,
      syncMachine,
    ],
  );

  // Following the machine the user is among, and no other: the terminal
  // page shown follows its machine, leaving it stops.
  useEffect(() => {
    const prev = watchedMachineRef.current;
    watchedMachineRef.current = watched;
    const ops = opsRef.current;
    if (!ops?.connected || connectionStatus !== 'connected' || prev === watched) return;
    if (prev) ignore(() => ops.unwatchTerminals(prev));
    if (watched) ignore(() => ops.watchTerminals(watched));
  }, [watched, connectionStatus, opsRef, watchedMachineRef]);

  /** Reads a machine's chats (all of them, those of no pane too): the
   * menu's chats not open. Resolves once they are in the store. */
  const loadMachineChats = useCallback(
    async (machineId: string): Promise<void> => {
      const ops = opsRef.current;
      if (!ops?.connected) return;
      const reply = await ops.listChats(machineId).promise;
      const res = reply.ok ? (reply.result as { chats?: unknown } | undefined) : undefined;
      if (!reply.ok) throw new Error(reply.error ?? 'chat_list_failed');
      if (!Array.isArray(res?.chats)) return;
      const parsed = (res.chats as unknown[]).map(parseChatState).filter((st): st is HubChatState => st !== null);
      applyMachineChatStates(machineId, parsed, false);
      noteChats(machineId, parsed);
    },
    [opsRef, applyMachineChatStates, noteChats],
  );

  /** Shows a chat: its page attaches it (ChatPage). */
  const openChatSession = useCallback(
    (machineId: string, chatId: string) => {
      navigate({ page: 'chat', machineId, chatId });
      setLiveBanner(null);
      setQueueError(null);
    },
    [setLiveBanner, setQueueError],
  );

  /** Shows a terminal: its page attaches it. */
  const openTerminalSession = useCallback(
    (machineId: string, terminal: string) => {
      navigate({ page: 'terminal', machineId, terminal });
      setLiveBanner(null);
      setQueueError(null);
    },
    [setLiveBanner, setQueueError],
  );

  return { syncAllHubData, openChatSession, openTerminalSession, loadMachineChats };
}
