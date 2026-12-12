// What a terminal's pane (vt/pane.ts) asks of the client it runs in beyond
// its stream and its options (PaneOptions): the terminal's context menu,
// opening a link the pointer clicks with ⌘/Ctrl, and what programs'
// clipboard writes do (vt/clipboard.ts, terminal.programClipboard) with the
// toasts that tell of them. The desktop app gives them (desktopHosts.ts, set
// at its start); a client that gives none (the Mobile PWA) has the browser's
// own menu, web links opened as the browser opens them and no file links,
// and programs' clipboard writes ignored.
import { safeWebUrl } from '../lib/webUrl';
import type { LinkContext } from '../terminal/links';

/** A link in a terminal: a web address, or a path on its machine. */
export interface VtLink {
  kind: 'url' | 'path';
  text: string;
}

/** What the terminal's context menu offers where it was opened. */
export interface VtMenu {
  ctx: LinkContext;
  link?: VtLink;
  copy?: () => void;
  paste?: () => void;
  find?: () => void;
  /** Selects the screen and the scrollback. */
  selectAll?: () => void;
  /** Clears this view's screen above the cursor and its scrollback
   * (Terminal.clearHistory); absent while a full-screen program has the
   * alternate screen. */
  clear?: () => void;
  /** The selection's text, when there is one (actions on it). */
  selection?: string;
}

/** A toast's button (state/store.ts ToastAction). */
export interface VtToastAction {
  label: string;
  run(): void;
  sticky?: boolean;
  ttl?: number;
}

export interface VtHost {
  /** Opens the terminal's context menu at the event (menus.tsx surfaceMenu). */
  contextMenu?(ev: MouseEvent, menu: VtMenu): void;
  /** Opens a link (terminal/openLink.ts). */
  openLink?(link: VtLink, ctx: LinkContext): void;
  /** What a program's clipboard write does (terminal.programClipboard). */
  programClipboard?(): 'auto' | 'ask' | 'off';
  /** Shows a toast; returns its id. */
  toast?(message: string, action?: VtToastAction, ttl?: number): number;
  /** Removes a toast shown before. */
  dismissToast?(id: number): void;
  /** A link was underlined for ⌘/Ctrl held over it: the key held is the
   * link's, not a gesture of the client's (the key hints', keyHints.ts). */
  linkShown?(): void;
}

/** The client's answers; empty until it sets them (setVtHost). */
export const vtHost: VtHost = {};

/** Sets the client's answers, before any terminal is shown. */
export function setVtHost(host: VtHost): void {
  Object.assign(vtHost, host);
}

/** Opens a link as the client does; without its answer a web address opens
 * as the browser opens one, and a path does nothing. */
export function openVtLink(link: VtLink, ctx: LinkContext): void {
  if (vtHost.openLink) return vtHost.openLink(link, ctx);
  if (link.kind !== 'url') return;
  const url = safeWebUrl(link.text);
  if (url !== undefined) window.open(url, '_blank', 'noopener,noreferrer');
}
