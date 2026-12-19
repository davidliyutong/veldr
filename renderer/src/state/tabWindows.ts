import { create } from 'zustand';

export interface DetachedRecord {
  winId: string;
  m: string;
  panes: string[];
}

/** Tracks tabs currently open in detached windows (used by the main window to
 * hide them from its tab bar and coordinate focus / dock-back). */
export const useDetachedTabs = create<{ records: Record<string, DetachedRecord> }>(() => ({ records: {} }));
