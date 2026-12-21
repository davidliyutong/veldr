import { commandWindow } from '@workspace/ui/window';
// Incoming VS Code bridge event handlers (/ws `bridge.*` messages) and
// focused-terminal tracking for "Send to Agent".
import { actions, workspaceTitle } from '@host/workspace';
import { startDownload } from '@host/transfers';
import { t } from '@host/i18n';
import { commandEnabled, keyContext } from '@host/keymap';
import { withPane } from '@workspace/terminal/panes';
import { useStore } from '@host/windowState';
import { terms, useTerms } from '@host/terminals';
import * as L from '@host/layout';
import { noteFocusedTerminal, sendTarget } from './bridge';
import { frameOfWindow, setNativeFocused, useFrames, windowFocused } from './frames';

const textVal = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
const stringList = (v: unknown) => (Array.isArray(v) ? v.filter((f): f is string => typeof f === 'string') : undefined);

const pendingPastes = new Set<() => void>();

/** Cancels any pending deferred pastes waiting for a terminal pane to mount. */
export function cancelPendingPastes(): void {
  for (const cancel of pendingPastes) cancel();
  pendingPastes.clear();
}

/** Text sent from VS Code ("Send to agent") is pasted, not submitted, into
 * the terminal sendTarget picks: an agent of the sending VS Code pane's tab
 * or workspace. The page whose pane that is takes it. */
export function pasteToAgent(m: string, text: string, window?: string, folders?: string[], onDone?: () => void): (() => void) | undefined {
  const s = useStore.getState();
  const target = sendTarget(m, window, folders);
  if (!target) return undefined;
  const { terminal, workspace } = target;
  if (!terminal) {
    const ws = workspace ? terms.layout(m)?.workspaces.find((w) => w.id === workspace) : undefined;
    s.toast(ws ? t('code.noAgentInWorkspace', { workspace: workspaceTitle(m, ws) }) : t('code.noAgentPane'));
    return undefined;
  }
  // Shown first, so the terminal is attached and takes the paste once mounted.
  actions.focusPane(m, terminal);
  return withPane(m, terminal, (h) => {
    h.paste(text);
    h.focus();
    onDone?.();
  });
}

/** VS Code's explorer asked for a download (bridge.download). Every page
 * hears it; the page whose VS Code pane shows that window downloads, else
 * the page with the focus (which has the VS Code that asked). */
export function bridgeDownload(m: string, paths: string[], window?: string): void {
  if (!Array.isArray(paths)) return;
  if (!(window && frameOfWindow(m, window)) && !commandWindow()?.document.hasFocus()) return;
  startDownload(
    m,
    paths.filter((p) => typeof p === 'string'),
  );
}

/** VS Code's key for closing, pressed in a window without editors
 * (bridge.close; the extension binds it there, as VS Code closes such a
 * window): closes the VS Code pane showing that window, when this page has
 * the keyboard there, as pane.close would (not the last pane of a pinned
 * tab). Every other key in a VS Code pane is VS Code's first. */
function closeWindowPane(m: string, window: string, folders?: string[]): void {
  const k = windowFocused(m, window, folders);
  const fr = k ? useFrames.getState().frames[k] : undefined;
  if (!fr || keyContext() === 'dialog' || !commandEnabled('pane.close')) return;
  const pane = L.codeKey(fr.id);
  const layout = terms.layout(fr.m);
  if (layout && L.onlyPaneOfPinnedTab(layout, pane)) return;
  void actions.closePane(fr.m, pane);
}

/** The extension's key for leaving VS Code, pressed in a window
 * (bridge.leave): when this page has the keyboard in that window's pane,
 * it moves to the pane's header, where the page's keys work (code.open
 * then hides VS Code again). */
function leaveWindowPane(m: string, window: string, folders?: string[]): void {
  const k = windowFocused(m, window, folders);
  const fr = k ? useFrames.getState().frames[k] : undefined;
  if (!fr || keyContext() === 'dialog') return;
  setNativeFocused(undefined);
  const pane = L.codeKey(fr.id);
  const header = commandWindow()?.document.querySelector<HTMLElement>(
    `.pane-header[data-m="${CSS.escape(fr.m)}"][data-pane="${CSS.escape(pane)}"]`,
  );
  header?.focus({ preventScroll: true });
}

/** Tracks the last focused terminal per workspace so "Send to Agent" knows
 * which terminal to paste into when no agent is running in the workspace. */
export function followFocusedTerminals(): () => void {
  const initM = useStore.getState().machineId;
  const initLayout = initM ? useTerms.getState().machines[initM]?.layout : undefined;
  if (initM && initLayout) noteFocusedTerminal(initM, initLayout);
  return useTerms.subscribe((st, prev) => {
    const m = useStore.getState().machineId;
    const layout = m ? st.machines[m]?.layout : undefined;
    if (layout && layout !== (m ? prev.machines[m]?.layout : undefined)) {
      noteFocusedTerminal(m!, layout);
    }
  });
}

/** Legacy top-level /ws `bridge.*` handlers owned by the VS Code plugin. */
export const vscodeHubEvents: Readonly<Record<string, (msg: Record<string, unknown>) => void>> = {
  'bridge.send': (msg) => {
    const m = typeof msg.m === 'string' ? msg.m : '';
    const text = typeof msg.text === 'string' ? msg.text : '';
    let settled = false;
    const cancel = pasteToAgent(m, text, textVal(msg.window), stringList(msg.folders), () => {
      settled = true;
      if (cancel) pendingPastes.delete(cancel);
    });
    if (cancel && !settled) pendingPastes.add(cancel);
  },
  'bridge.download': (msg) => {
    bridgeDownload(typeof msg.m === 'string' ? msg.m : '', msg.paths as string[], textVal(msg.window));
  },
  'bridge.focus': (msg) => {
    const win = textVal(msg.window);
    if (win) void windowFocused(msg.m as string, win, stringList(msg.folders));
  },
  'bridge.close': (msg) => {
    const win = textVal(msg.window);
    if (win) closeWindowPane(msg.m as string, win, stringList(msg.folders));
  },
  'bridge.leave': (msg) => {
    const win = textVal(msg.window);
    if (win) leaveWindowPane(msg.m as string, win, stringList(msg.folders));
  },
};
