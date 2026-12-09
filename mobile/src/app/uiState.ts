// Where the user is on a Hub (the chat or terminal page shown, else the
// home list), kept per (account, Hub) in IndexedDB and shown again at the
// next start, above the home list so that going back leads there: the chat
// or terminal page then attaches what it shows once the Hub is connected.
// The menu's pages are passing places and are not kept.
import { useMobileStore, type MobileAppState } from '../state/mobileStore.ts';
import type { IsolatedUiStateRecord, MobileNamespaceStore } from '../storage/index.ts';
import { basePage } from './nav.ts';
import { navigate } from './navigation.ts';

/** How long after the last change the place is written. */
export const UI_STATE_WRITE_MS = 500;

interface Place {
  readonly page: IsolatedUiStateRecord['activeTab'];
  readonly machineId: string | null;
  readonly id: string | null;
}

function placeOf(s: MobileAppState): Place {
  const p = basePage(s.nav);
  if (p.page === 'chat') return { page: 'chat', machineId: p.machineId, id: p.chatId };
  if (p.page === 'terminal') return { page: 'terminal', machineId: p.machineId, id: p.terminal };
  return { page: 'home', machineId: null, id: null };
}

const samePlace = (a: Place, b: Place): boolean => a.page === b.page && a.machineId === b.machineId && a.id === b.id;

/** Writes where the user is on hubId while it is the active Hub; returns the stop. */
export function keepUiState(storage: MobileNamespaceStore, accountId: string, hubId: string): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let last = placeOf(useMobileStore.getState());
  const write = () => {
    timer = undefined;
    const p = last;
    void storage
      .saveUiState({
        accountId,
        hubId,
        activeTab: p.page,
        selectedChatId: p.page === 'chat' ? p.id : null,
        selectedChatMachineId: p.page === 'chat' ? p.machineId : null,
        selectedTerminalId: p.page === 'terminal' ? p.id : null,
        selectedTerminalMachineId: p.page === 'terminal' ? p.machineId : null,
        updatedAt: Date.now(),
      })
      .catch(() => {});
  };
  const off = useMobileStore.subscribe((s) => {
    // Switching Hubs clears the place first: that is not this Hub's.
    if (s.activeHubId !== hubId) return;
    const p = placeOf(s);
    if (samePlace(p, last)) return;
    last = p;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(write, UI_STATE_WRITE_MS);
  });
  return () => {
    off();
    if (timer !== undefined) clearTimeout(timer);
  };
}

/** Shows the place kept, unless the user went elsewhere meanwhile. */
export function restoreUiState(ui: IsolatedUiStateRecord): void {
  const s = useMobileStore.getState();
  if (s.nav.length > 1) return;
  if (ui.activeTab === 'chat' && ui.selectedChatId && ui.selectedChatMachineId) {
    navigate({ page: 'chat', machineId: ui.selectedChatMachineId, chatId: ui.selectedChatId });
  } else if (ui.activeTab === 'terminal' && ui.selectedTerminalId && ui.selectedTerminalMachineId) {
    navigate({ page: 'terminal', machineId: ui.selectedTerminalMachineId, terminal: ui.selectedTerminalId });
  }
}
