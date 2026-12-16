// The shell's own right-click menus, for what the page draws no menu of its
// own for: inside a web page of the browser pane (its native view: back,
// forward, reload, the link, the image, editing, Inspect), and in the app's
// windows where the page left the right-click to the browser (a text field,
// selected text, an image: editing and Copy). The page's own menus
// (packages/ui/src/contextMenu.ts) cancel the right-click, so they never meet these.
// Built from Electron's `context-menu` parameters; main/contextMenu.ts shows
// them. Labels are the shell's messages (packages/desktop-contract/src/shell.en.ts).

import type { ShellKey } from '@workspace/desktop-contract/shell';

/** The parts of Electron's ContextMenuParams the menus read. */
export interface ContextParams {
  x: number;
  y: number;
  linkURL: string;
  srcURL: string;
  mediaType: string;
  hasImageContents: boolean;
  isEditable: boolean;
  selectionText: string;
  editFlags: { canUndo: boolean; canRedo: boolean; canCut: boolean; canCopy: boolean; canPaste: boolean; canSelectAll: boolean };
}

/** An item: Electron's own role (editing), or an action of the shell's. */
export type ContextRole = 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll';
export type ContextAction = 'back' | 'forward' | 'reload' | 'copyLink' | 'openLinkExternal' | 'copyImage' | 'copyImageAddress' | 'inspect';
export interface ContextItem {
  key: ShellKey;
  role?: ContextRole;
  action?: ContextAction;
  enabled?: boolean;
}
export type ContextEntry = ContextItem | 'sep';

/** Whether an address is a web page's (what Copy Link and Open in the
 * System Browser take; never `javascript:`, `file:` or a data URL). */
export function isWebAddress(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

/** Separators only between groups that have items, none at the ends. */
function groups(...parts: ContextItem[][]): ContextEntry[] {
  const out: ContextEntry[] = [];
  for (const p of parts) {
    if (!p.length) continue;
    if (out.length) out.push('sep');
    out.push(...p);
  }
  return out;
}

function editing(p: ContextParams): ContextItem[] {
  if (p.isEditable) {
    return [
      { key: 'desktop.menu.undo', role: 'undo', enabled: p.editFlags.canUndo },
      { key: 'desktop.menu.redo', role: 'redo', enabled: p.editFlags.canRedo },
      { key: 'desktop.menu.cut', role: 'cut', enabled: p.editFlags.canCut },
      { key: 'desktop.menu.copy', role: 'copy', enabled: p.editFlags.canCopy },
      { key: 'desktop.menu.paste', role: 'paste', enabled: p.editFlags.canPaste },
      { key: 'desktop.menu.selectAll', role: 'selectAll', enabled: p.editFlags.canSelectAll },
    ];
  }
  return p.selectionText.trim() ? [{ key: 'desktop.menu.copy', role: 'copy' }] : [];
}

function link(p: ContextParams): ContextItem[] {
  if (!isWebAddress(p.linkURL)) return [];
  return [
    { key: 'desktop.context.openLinkExternal', action: 'openLinkExternal' },
    { key: 'desktop.context.copyLink', action: 'copyLink' },
  ];
}

function image(p: ContextParams): ContextItem[] {
  if (p.mediaType !== 'image' || !p.hasImageContents) return [];
  return [
    { key: 'desktop.context.copyImage', action: 'copyImage' },
    ...(isWebAddress(p.srcURL) ? [{ key: 'desktop.context.copyImageAddress', action: 'copyImageAddress' } as ContextItem] : []),
  ];
}

/** A web page's menu in the browser pane. Navigation shows on the page
 * itself, not over a link, an image or text. */
export function browserViewMenu(p: ContextParams, nav: { canGoBack: boolean; canGoForward: boolean }): ContextEntry[] {
  const onPage = !p.isEditable && !p.selectionText.trim() && !isWebAddress(p.linkURL) && p.mediaType !== 'image';
  const navigation: ContextItem[] = onPage
    ? [
        { key: 'desktop.context.back', action: 'back', enabled: nav.canGoBack },
        { key: 'desktop.context.forward', action: 'forward', enabled: nav.canGoForward },
        { key: 'desktop.context.reload', action: 'reload' },
      ]
    : [];
  return groups(navigation, link(p), image(p), editing(p), [{ key: 'desktop.context.inspect', action: 'inspect' }]);
}

/** The menu of an app window where the page drew none: editing, Copy, an
 * image or a link; nothing (no menu) on anything else. Inspect only in
 * development. */
export function appWindowMenu(p: ContextParams, opts: { inspect: boolean }): ContextEntry[] {
  const own = groups(link(p), image(p), editing(p));
  if (!own.length && !opts.inspect) return [];
  return groups(link(p), image(p), editing(p), opts.inspect ? [{ key: 'desktop.context.inspect', action: 'inspect' }] : []);
}
