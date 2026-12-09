// Windows of programs on machines (docs/features/14-gui-windows.md). The
// hub sends each machine's display state; a window that appeared while
// this page was open is "unseen" until it is opened, and marked on its
// terminal's pane. A window collapsed from its browser window (its
// toolbar) is "collapsed" until it is shown again: the program runs on,
// nothing of it is sent.

import { create } from 'zustand';
import { APP_SLUG } from '../brand';
import { request } from '../lib/api';
import { announceClose } from './collapsed';

export interface GuiWindow {
  id: number;
  title: string;
  w: number;
  h: number;
  pid?: number;
  /** Terminal of the machine's terminal core the program runs in. */
  terminal?: string;
  /** The window this one is a dialog of. */
  transient?: number;
}

export type GuiPhase =
  'off' | 'paused' | 'local' | 'unsupported' | 'unavailable' | 'installing' | 'starting' | 'ready' | 'error' | 'disconnected';

/** One of a machine's NVIDIA GPUs (index as nvidia-smi counts them). */
export interface GuiGpu {
  index: number;
  uuid: string;
  minor: number;
  model?: string;
  pci?: string;
}

/** A display of another kind or GPU that waits for these programs to end. */
export interface GuiPending {
  kind: string;
  gpu?: string;
  procs: { pid: number; comm: string }[];
}

/** What overrides a machine's settings for now (until restored, or the
 * hub restarts). */
export interface GuiOverrides {
  paused?: boolean;
  no_gpu?: boolean;
  blocked?: string[];
}

export interface GuiErrorDetail {
  code: string;
  path?: string;
  owner?: string;
  user?: string;
  mode?: string;
  owned_by_self?: boolean;
}

export interface GuiState {
  m: string;
  phase: GuiPhase;
  error?: string;
  error_detail?: GuiErrorDetail;
  /** VirtualGL works on the machine. */
  gpu?: boolean;
  /** The kind of the display that is ready: xwayland draws with a GPU. */
  display?: 'xvfb' | 'xwayland';
  /** On a machine with several NVIDIA GPUs, the one (as nvidia-smi counts
   * them) windows of Vulkan programs come from. */
  vulkan_gpu?: number;
  /** New panes' programs see only the GPUs of their CUDA_VISIBLE_DEVICES. */
  pick?: boolean;
  /** The machine's NVIDIA GPUs, the one the display draws with, and the
   * chosen one when it is blocked for now (the driver's first is used). */
  gpus?: GuiGpu[];
  display_gpu?: string;
  choice_blocked?: string;
  pending?: GuiPending;
  overrides?: GuiOverrides;
  /** Another connection controls the windows; this one views them. */
  view_only?: boolean;
  windows: GuiWindow[];
}

export const guiKey = (m: string, id: number) => `${m}|${id}`;

interface GuiStore {
  machines: Record<string, GuiState>;
  unseen: Record<string, true>;
  /** Machines whose display error the user dismissed; it shows again once
   * the display left the error phase and failed again. */
  dismissed: Record<string, true>;
  /** Windows collapsed from their browser window, by guiKey. */
  collapsed: Record<string, true>;
  setState(st: GuiState): void;
  markSeen(m: string, id: number): void;
  markCollapsed(m: string, id: number): void;
  dismiss(m: string): void;
}

/** keys without those of machine m's windows not in ids. */
function present(keys: Record<string, true>, m: string, ids: Set<number>): Record<string, true> {
  const out = { ...keys };
  for (const k of Object.keys(out)) {
    const i = k.lastIndexOf('|');
    if (k.slice(0, i) === m && !ids.has(Number(k.slice(i + 1)))) delete out[k];
  }
  return out;
}

export const useGui = create<GuiStore>((set) => ({
  machines: {},
  unseen: {},
  dismissed: {},
  collapsed: {},
  setState: (st) =>
    set((s) => {
      const prev = s.machines[st.m];
      const ids = new Set(st.windows.map((w) => w.id));
      const unseen = present(s.unseen, st.m, ids);
      const collapsed = present(s.collapsed, st.m, ids);
      // Windows present when the page loaded are not new.
      if (prev) {
        const before = new Set(prev.windows.map((w) => w.id));
        for (const w of st.windows) if (!before.has(w.id)) unseen[guiKey(st.m, w.id)] = true;
      }
      let dismissed = s.dismissed;
      if (st.phase !== 'error' && dismissed[st.m]) {
        dismissed = { ...dismissed };
        delete dismissed[st.m];
      }
      return { machines: { ...s.machines, [st.m]: st }, unseen, dismissed, collapsed };
    }),
  dismiss: (m) => set((s) => ({ dismissed: { ...s.dismissed, [m]: true } })),
  markSeen: (m, id) =>
    set((s) => {
      const k = guiKey(m, id);
      if (!s.unseen[k] && !s.collapsed[k]) return s;
      const unseen = { ...s.unseen };
      const collapsed = { ...s.collapsed };
      delete unseen[k];
      delete collapsed[k];
      return { unseen, collapsed };
    }),
  markCollapsed: (m, id) =>
    set((s) => {
      const k = guiKey(m, id);
      if (s.collapsed[k] || !s.machines[m]?.windows.some((w) => w.id === id)) return s;
      return { collapsed: { ...s.collapsed, [k]: true } };
    }),
}));

/** Windows of programs in a terminal, in the order they appeared. */
export function terminalWindows(g: GuiStore, m: string, terminal: string): GuiWindow[] {
  return (g.machines[m]?.windows ?? []).filter((w) => w.terminal === terminal);
}

export function guiUrl(m: string, id: number): string {
  return `/m/${encodeURIComponent(m)}/gui/${id}`;
}

/** Asks a program window to close, as its own close button does (the
 * program may ask first, or stay): a browser window of the app showing it
 * closes, and the hub closes the program window once, after its grace, no
 * window of any client shows it. Resolves with whether the hub took the
 * request. */
export async function closeGuiWindow(m: string, id: number): Promise<boolean> {
  announceClose(m, id);
  try {
    return (await request(`${guiUrl(m, id)}/close`, { method: 'POST' })).ok;
  } catch {
    return false;
  }
}

/** Opens (or brings forward) the browser window showing a program window.
 * Returns false when the browser blocked the pop-up. */
export function openGuiWindow(m: string, w: GuiWindow): boolean {
  const win = window.open(
    guiUrl(m, w.id),
    `${APP_SLUG}-gui-${m}-${w.id}`,
    `popup,width=${Math.max(w.w, 240)},height=${Math.max(w.h, 160)}`,
  );
  if (!win) return false;
  win.focus();
  useGui.getState().markSeen(m, w.id);
  return true;
}

/** Parses a GUI window page path: /m/{machine}/gui/{window}. */
export function parseGuiPath(path: string): { m: string; id: number } | undefined {
  const r = /^\/m\/([^/]+)\/gui\/(\d+)\/?$/.exec(path);
  return r ? { m: decodeURIComponent(r[1]), id: Number(r[2]) } : undefined;
}
