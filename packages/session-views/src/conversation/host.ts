// What the conversation view (Conversation.tsx) asks of the client it runs
// in, beyond its chat's source (source.ts): the transcript's context menu
// and Cmd+F (the app's find targets and its find bar). The desktop app gives
// them (desktopHost.ts, set at its start); a client that gives none (the
// Mobile PWA) has the browser's own menu, and its conversations no find.
import type { ComponentType, MouseEvent, RefObject } from 'react';
import type { FindBarProps, FindTargetHandlers } from '@workspace/ui/FindBar';
import type { FilePickerProps } from '@workspace/conversation/source';
import type { Item } from '@workspace/conversation/model';

export interface TranscriptMenuContext {
  /** Looks up the conversation item by `[data-item]` id for clean Markdown copy. */
  getItem?: (id: string) => Item | undefined;
  /** Opens a file path at optional line & column from a right-clicked file link. */
  openFile?: (path: string, line?: number, col?: number) => void;
  /** Machine id for "Open in VS Code" when the vscode plugin is enabled. */
  machine?: string;
  /** The chat's folder: what Copy Relative Path counts from. */
  dir?: string;
  /** Puts a text, quoted, into the composer (Quote in Reply); absent where
   * there is no composer (read-only, a terminal's preview). */
  quote?: (text: string) => void;
}

export interface ConversationHost {
  recordToolLayout?(row: HTMLElement): void;
  /** Only clients with a workspace browser offer attachment by path. */
  FilePicker?: ComponentType<FilePickerProps>;
  /** Opens the transcript's context menu (transcriptMenu.tsx). */
  transcriptMenu?(e: MouseEvent<HTMLElement>, ctx: TranscriptMenuContext): void;
  /** Registers the conversation as a target of Cmd+F (findTarget.ts
   * useFindTarget); a hook, set before anything is rendered. */
  useFindTarget?(key: string, containerRef: RefObject<HTMLElement | null>, handlers: FindTargetHandlers, active?: boolean): void;
  /** The find bar shown while finding (workbench/FindBar.tsx). */
  FindBar?: ComponentType<FindBarProps>;
  /** Opens a Settings page/row in the desktop app (absent on clients without Settings). */
  openSettings?(target: { page: string; machine?: string; row?: string }): void;
}

/** The client's answers; empty until it sets them (setConversationHost). */
export const conversationHost: ConversationHost = {};

/** Sets the client's answers, before anything is rendered. */
export function setConversationHost(host: ConversationHost): void {
  Object.assign(conversationHost, host);
}
