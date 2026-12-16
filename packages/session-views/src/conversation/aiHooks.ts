// Cycle-free leaf registry allowing the AI plugin to contribute message
// actions (Translate) and Composer speech controls into the conversation view
// without creating circular imports or invalidating AgentMessage memoization.
import type { ComponentType } from 'react';
import { focusTargets } from '@workspace/client-core/focusTargets';
import { create } from 'zustand';

export interface MessageActionTarget {
  text: string;
  role: 'user' | 'agent';
  itemId: string;
}

export interface MessageActionContribution {
  id: string;
  label: () => string;
  onSelect: (target: MessageActionTarget, anchor?: HTMLElement | null) => void;
}

export interface ComposerInsertRange {
  start: number;
  end: number;
  previousText: string;
}

export interface ComposerSpeechProps {
  targetId: string;
  label: string;
  disabled: boolean;
  viewOnly: boolean;
  insertText: (text: string) => ComposerInsertRange | void;
  replaceRange?: (start: number, end: number, replacement: string) => boolean;
  getDraft: () => string;
  setDraft: (value: string) => void;
  focusInput: () => void;
}

export interface ComposerDictationTarget {
  id: string;
  label: string;
  viewOnly: boolean;
  el: HTMLElement | null;
  focusedAt: number;
  getDraft: () => string;
  insertText: (text: string) => ComposerInsertRange | void;
  replaceRange?: (start: number, end: number, replacement: string) => boolean;
  /** Where text goes in without replacing a selection: the end of the
   * user's selection, else the end of the draft. */
  caret?: () => number;
  setDraft: (value: string) => void;
  focus: () => void;
}

interface ConversationAiHooksState {
  messageActions: readonly MessageActionContribution[];
  composerSpeech?: ComponentType<ComposerSpeechProps>;
  composers: Record<string, ComposerDictationTarget>;
}

export const useConversationAiHooks = create<ConversationAiHooksState>(() => ({
  messageActions: [],
  composers: {},
}));

const composers = focusTargets(
  () => useConversationAiHooks.getState().composers,
  (composers) => useConversationAiHooks.setState({ composers }),
);
export const composerRegistration = composers.registration;

// Do not keep the last sent prompt in the window store. The delivery
// callback belongs to both the original composer and its consumer.
type SentListener = (id: string) => ((text: string) => void) | undefined;
let sentListener: { notify: SentListener } | undefined;
export function registerComposerDictationTarget(target: ComposerDictationTarget) {
  const handle = composers.register(target);
  return Object.assign(handle, {
    prepareSend() {
      const owner = sentListener;
      if (!owner || !handle.current()) return;
      const accept = owner.notify(handle.id);
      if (!accept) return;
      return (text: string) => {
        if (owner === sentListener && handle.current()) accept(text);
      };
    },
  });
}

let actionOwner: symbol | undefined;
let speechOwner: symbol | undefined;

export function registerConversationAiHooks(next: {
  messageActions?: readonly MessageActionContribution[];
  composerSpeech?: ComponentType<ComposerSpeechProps>;
  prepareSend?: SentListener;
}): () => void {
  const listener = next.prepareSend && { notify: next.prepareSend };
  if (listener) sentListener = listener;
  const owner = Symbol();
  if (next.messageActions) actionOwner = owner;
  if (next.composerSpeech) speechOwner = owner;
  useConversationAiHooks.setState((cur) => ({
    messageActions: next.messageActions ?? cur.messageActions,
    composerSpeech: next.composerSpeech ?? cur.composerSpeech,
  }));
  return () => {
    if (listener && sentListener === listener) sentListener = undefined;
    const actions = actionOwner === owner;
    const speech = speechOwner === owner;
    if (!actions && !speech) return;
    if (actions) actionOwner = undefined;
    if (speech) speechOwner = undefined;
    useConversationAiHooks.setState((cur) => ({
      messageActions: actions ? [] : cur.messageActions,
      composerSpeech: speech ? undefined : cur.composerSpeech,
    }));
  };
}
