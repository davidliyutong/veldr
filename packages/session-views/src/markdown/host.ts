// What rendered Markdown (MarkdownBody.tsx) asks of the client it runs in:
// the extra entries of a file link's menu, how a machine's document opens a
// web link, and how an image file of a machine is drawn. The desktop app
// gives them (desktopHost.ts, set at its start); a client that gives none
// (the Mobile PWA, which renders chats without a machine's files) has a file
// link's Open File and Copy Path, web links that open as the browser opens
// them, and images drawn from their resolved address.
import type { ComponentType, ImgHTMLAttributes } from 'react';
import type { MenuEntry } from '@workspace/ui/contextMenu';
import type { MarkdownBase, MarkdownFileTarget } from './links';

export interface MarkdownHost {
  explorerEntries?(base: MarkdownBase, path: string): MenuEntry[];
  /** Entries a file link's menu offers after Open File (the desktop app's
   * Open in VS Code). */
  pathMenuEntries?(base: MarkdownBase | undefined, target: MarkdownFileTarget): MenuEntry[];
  /** Opens a web address a document of machine m links (the desktop app's
   * terminal/openLink.ts); absent, the link opens as the browser opens it. */
  openWebLink?(href: string, m: string, opts: { ask?: boolean }): void;
  /** Draws an image file of machine m (the desktop app's media cache,
   * components/MachineImage.tsx); absent, an image of its address. */
  MachineImage?: ComponentType<{ m: string; path: string } & Omit<ImgHTMLAttributes<HTMLImageElement>, 'src'>>;
}

/** The client's answers; empty until it sets them (setMarkdownHost). */
export const markdownHost: MarkdownHost = {};

/** Sets the client's answers, before anything is rendered. */
export function setMarkdownHost(host: MarkdownHost): void {
  Object.assign(markdownHost, host);
}
