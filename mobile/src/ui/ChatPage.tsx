// A chat's page body: the desktop app's conversation view
// (packages/session-views/src/conversation/Conversation.tsx: its virtual list, Markdown, tool
// calls, permission and question cards and composer) on the phone's source
// of the chat (../chat/source.ts). It is a chunk of its own, loaded when a
// chat is first shown, with the web UI's messages of the phone's language;
// its bar is the session page's (SessionPages.tsx), drawn before it loads.
import { useEffect, useState } from 'react';
import { Conversation } from '@workspace/session-views/conversation/Conversation';
import { LoadingState } from '@workspace/ui/States';
import '../styles/chat.css';
import { loadWebLocale } from '../app/language.ts';
import { useChatSource, type PhoneChatSource } from '../chat/source.ts';
import type { Locale } from '../i18n/index.ts';
import type { MobileOpsClient } from '../ops/index.ts';
import { activePlugin } from '@workspace/client-core/plugins';
import { useMobileStore } from '../state/mobileStore.ts';

/** How long after the last event shown the chat is marked seen up to it. */
export const SEEN_DELAY_MS = 400;

/** The web UI's messages in the phone's language, before the page is shown. */
export function prepareChatPage(locale: Locale): Promise<unknown> {
  return loadWebLocale(locale).catch(() => undefined);
}

export interface ChatPageProps {
  readonly ops: MobileOpsClient;
  readonly machineId: string;
  readonly chatId: string;
  readonly locale: Locale;
  /** The agent's kind (spec/generated/session.json). */
  readonly kind?: string;
  /** The chat was shown up to its stored event seq. */
  readonly onSeen: (seq: number) => void;
  /** Opens a side chat of the chat (`/btw`) with the question; without it
   * the chat has none. */
  readonly onSideChat?: (question: string) => Promise<void>;
}

/** Tells onSeen the last stored event shown, a moment after it came, while
 * the page is visible. */
function useSeen(source: PhoneChatSource | undefined, onSeen: (seq: number) => void): void {
  useEffect(() => {
    if (!source) return;
    let told = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tell = () => {
      timer = undefined;
      const seq = source.lastSeq();
      if (seq <= told || (typeof document !== 'undefined' && document.visibilityState !== 'visible')) return;
      told = seq;
      onSeen(seq);
    };
    const off = source.subscribe((event) => {
      if (event.t === 'reset') told = 0;
      if (timer === undefined) timer = setTimeout(tell, SEEN_DELAY_MS);
    });
    const onVisible = () => {
      if (document.visibilityState === 'visible' && timer === undefined) timer = setTimeout(tell, SEEN_DELAY_MS);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      off();
      if (timer !== undefined) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [source, onSeen]);
}

export function ChatPage({ ops, machineId, chatId, locale, kind, onSeen, onSideChat }: ChatPageProps) {
  const source = useChatSource(ops, machineId, chatId);
  const pricingEnabled = useMobileStore((s) => activePlugin(s.plugins, 'pricing'));
  useSeen(source, onSeen);

  // The web UI's messages follow the phone's language.
  const [, setShownLocale] = useState(locale);
  useEffect(() => {
    let current = true;
    void prepareChatPage(locale).then(() => {
      if (current) setShownLocale(locale);
    });
    return () => {
      current = false;
    };
  }, [locale]);

  return (
    <div className="chat-page">
      {source ? (
        <Conversation
          key={`${machineId}:${chatId}`}
          source={source}
          kind={kind ?? ''}
          minimap={false}
          pricingEnabled={pricingEnabled}
          onSideChat={onSideChat}
        />
      ) : (
        <LoadingState />
      )}
    </div>
  );
}
