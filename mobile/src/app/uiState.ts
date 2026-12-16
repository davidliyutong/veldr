// @state mobile-place | Account, hub and pairing | base page changes | restore on the home page | retire on pairing replacement | Current navigation stack
// @state-input mobile-navigation | Overlays leave the base page unchanged
// @state-input mobile-sessions | Reject a delayed write to a replacement pairing
// Where the user is on a Hub (the chat or terminal page shown, else the
// home list), kept per (account, Hub) in IndexedDB and shown again at the
// next start, above the home list so that going back leads there: the chat
// or terminal page then attaches what it shows once the Hub is connected.
// The menu's pages are passing places and are not kept.
import { isSelected } from '../state/pairing.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import type { HubPairingRecord, IsolatedUiStateRecord, MobileNamespaceStore } from '../storage/index.ts';
import { basePage, sameEntry } from './nav.ts';
import { navigate } from './navigation.ts';

/** How long after the last change the place is written. */
export const UI_STATE_WRITE_MS = 500;

// Only the storage boundary uses the flat IndexedDB fields.
function storedPlace(page: ReturnType<typeof basePage>) {
  const empty = { selectedChatId: null, selectedChatMachineId: null, selectedTerminalId: null, selectedTerminalMachineId: null };
  switch (page.page) {
    case 'chat':
      return { ...empty, activeTab: page.page, selectedChatId: page.chatId, selectedChatMachineId: page.machineId } as const;
    case 'terminal':
      return { ...empty, activeTab: page.page, selectedTerminalId: page.terminal, selectedTerminalMachineId: page.machineId } as const;
    case 'home':
      return { ...empty, activeTab: page.page } as const;
  }
}

/** Writes where the user is on hubId while it is the active Hub; returns the stop. */
export function keepUiState(storage: MobileNamespaceStore, pairing: HubPairingRecord): () => void {
  const { accountId, hubId } = pairing;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let last = basePage(useMobileStore.getState().nav);
  const write = () => {
    timer = undefined;
    void storage
      .saveUiState(
        {
          accountId,
          hubId,
          ...storedPlace(last),
          updatedAt: Date.now(),
        },
        pairing,
      )
      .catch(() => {});
  };
  const off = useMobileStore.subscribe((s) => {
    // Switching Hubs clears the place first: that is not this Hub's.
    if (!isSelected(s, pairing)) return;
    const p = basePage(s.nav);
    if (sameEntry(p, last)) return;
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
