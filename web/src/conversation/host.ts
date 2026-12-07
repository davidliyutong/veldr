// What the conversation view (Conversation.tsx) asks of the client it runs
// in, beyond its chat's source (source.ts): the transcript's context menu
// and Cmd+F (the app's find targets and its find bar). The desktop app gives
// them (desktopHost.ts, set at its start); a client that gives none (the
// Mobile PWA) has the browser's own menu, and its conversations no find.
import type { ComponentType, MouseEvent, RefObject } from 'react';
import type { PaneFindBarProps } from '../components/FindBar';
import type { FindTargetHandlers } from '../findTarget';
import type { TranscriptMenuContext } from './transcriptMenu';

export interface ConversationHost {
  /** Opens the transcript's context menu (transcriptMenu.tsx). */
  transcriptMenu?(e: MouseEvent<HTMLElement>, ctx: TranscriptMenuContext): void;
  /** Registers the conversation as a target of Cmd+F (findTarget.ts
   * useFindTarget); a hook, set before anything is rendered. */
  useFindTarget?(key: string, containerRef: RefObject<HTMLElement | null>, handlers: FindTargetHandlers, active?: boolean): void;
  /** The find bar shown while finding (components/FindBar.tsx). */
  FindBar?: ComponentType<PaneFindBarProps>;
  /** Opens a Settings page/row in the desktop app (absent on clients without Settings). */
  openSettings?(target: { page: string; machine?: string; row?: string }): void;
}

/** The client's answers; empty until it sets them (setConversationHost). */
export const conversationHost: ConversationHost = {};

/** Sets the client's answers, before anything is rendered. */
export function setConversationHost(host: ConversationHost): void {
  Object.assign(conversationHost, host);
}
