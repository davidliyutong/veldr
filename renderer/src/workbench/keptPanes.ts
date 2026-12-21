// @state mounted-panes | Tab view, machine and pane | A committed tab change, detach or close | Resolve a fresh leaf from the live layout | Drop on unmount and enforce separate hidden limits | Mounted editors, terminal emulators and conversations
// @state-input terminal-layout | The layout determines which previous panes are still open
import type { KeepMounted } from '../plugin-host/api';
import { paneView, viewActive } from '../plugin-host/registry';
import * as L from '../core/layout';
import { avExt } from '@workspace/terminal/links';

interface Placement {
  m: string;
  pane: string;
  /** Last visible bounds as fractions of the tab. */
  rect: L.Rect;
}
export type PlacedPane = Placement & { leaf: L.Leaf };
export type RecentPane = Placement & { pool: 'terminal' | KeepMounted };

// A terminal address such as t1 is only unique within its machine. React
// and the retention policy must agree about which mount is being reused.
export const slotKey = ({ m, pane }: Placement) => `${m}\n${pane}`;

export const MAX_KEPT_FILE_PANES = 16;
export const MAX_KEPT_CHAT_PANES = 20;
export const MAX_PROTECTED_CHAT_PANES = 24;

export function poolOf(leaf: L.Leaf): RecentPane['pool'] | undefined {
  if (L.isTerminalLeaf(leaf)) return 'terminal';
  // Never keep playing audio or video behind another tab.
  if (L.isPreviewLeaf(leaf)) return avExt.test(leaf.preview.path) ? undefined : 'document';
  if (L.isPluginLeaf(leaf)) return paneView(leaf.view.plugin, leaf.view.kind).def?.keepMounted?.(leaf.view);
}

/** Plan one render from the last committed placements. Resolving a hidden
 * pane also refreshes its view, e.g. when an editor changed path. */
export function planMountedPanes(
  previous: readonly RecentPane[],
  shown: readonly PlacedPane[],
  terminalLimit: number,
  resolve: (pane: Placement) => L.Leaf | null,
  active = viewActive,
) {
  const visible = new Set(shown.map(slotKey));
  const recent: RecentPane[] = [];
  for (const { leaf, m, pane, rect } of shown) {
    const pool = poolOf(leaf);
    if (pool) recent.push({ m, pane, rect, pool });
  }
  const left = {
    terminal: terminalLimit,
    document: MAX_KEPT_FILE_PANES,
    conversation: MAX_KEPT_CHAT_PANES,
    working: MAX_PROTECTED_CHAT_PANES,
  };
  const hidden: PlacedPane[] = [];
  for (const k of previous) {
    if (visible.has(slotKey(k))) continue;
    const leaf = resolve(k);
    if (!leaf || poolOf(leaf) !== k.pool) continue;
    const group = k.pool === 'conversation' && L.isPluginLeaf(leaf) && active(k.m, leaf.view) ? 'working' : k.pool;
    if (left[group] <= 0) continue;
    left[group]--;
    recent.push(k);
    hidden.push({ m: k.m, pane: k.pane, rect: k.rect, leaf });
  }
  return { recent, hidden };
}
