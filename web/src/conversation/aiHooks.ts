// Cycle-free leaf registry allowing the AI plugin to contribute message
// actions (Translate) and Composer speech controls into web/src/conversation
// without creating circular imports or invalidating AgentMessage memoization.
import type { ComponentType } from 'react';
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
  activeComposerId?: string;
  /** The draft a composer sent last (what dictation into it learns the
   * text the user kept from). */
  sent?: { id: string; text: string; seq: number };
}

export const useConversationAiHooks = create<ConversationAiHooksState>(() => ({
  messageActions: [],
  composers: {},
}));

const composerTokens = new WeakMap<ComposerDictationTarget, symbol>();

function cloneComposerWithFocusedAt(target: ComposerDictationTarget, focusedAt: number): ComposerDictationTarget {
  const token = composerTokens.get(target);
  const descriptors = Object.getOwnPropertyDescriptors(target);
  descriptors.focusedAt = { value: focusedAt, enumerable: true, writable: true, configurable: true };
  const copy = Object.defineProperties({}, descriptors) as ComposerDictationTarget;
  if (token) composerTokens.set(copy, token);
  return copy;
}

export function registerComposerDictationTarget(target: ComposerDictationTarget): () => void {
  const token = Symbol('composer-dictation-target');
  composerTokens.set(target, token);
  useConversationAiHooks.setState((cur) => ({
    composers: { ...cur.composers, [target.id]: target },
    activeComposerId: cur.activeComposerId ?? target.id,
  }));
  return () => {
    useConversationAiHooks.setState((cur) => {
      const current = cur.composers[target.id];
      if (!current || composerTokens.get(current) !== token) return cur;
      const next = { ...cur.composers };
      delete next[target.id];
      return {
        composers: next,
        activeComposerId: cur.activeComposerId === target.id ? undefined : cur.activeComposerId,
      };
    });
  };
}

let sentSeq = 0;

/** A composer sent its draft, text. */
export function notifyComposerSent(id: string, text: string): void {
  useConversationAiHooks.setState({ sent: { id, text, seq: ++sentSeq } });
}

export function markComposerDictationActive(id: string): void {
  useConversationAiHooks.setState((cur) => {
    const c = cur.composers[id];
    if (!c) return cur;
    return {
      composers: { ...cur.composers, [id]: cloneComposerWithFocusedAt(c, Date.now()) },
      activeComposerId: id,
    };
  });
}

export function registerConversationAiHooks(next: {
  messageActions?: readonly MessageActionContribution[];
  composerSpeech?: ComponentType<ComposerSpeechProps>;
}): () => void {
  useConversationAiHooks.setState((cur) => ({
    messageActions: next.messageActions ?? cur.messageActions,
    composerSpeech: next.composerSpeech ?? cur.composerSpeech,
  }));
  return () => {
    useConversationAiHooks.setState((cur) => ({
      messageActions: next.messageActions ? cur.messageActions.filter((a) => !next.messageActions!.includes(a)) : cur.messageActions,
      composerSpeech: cur.composerSpeech === next.composerSpeech ? undefined : cur.composerSpeech,
    }));
  };
}
