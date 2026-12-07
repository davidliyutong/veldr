// What the user does outside a chat's page: the inbox's quick answer to a
// permission and marking a chat seen. A chat's own commands are its page's
// (ChatPage, the chat's source), a terminal's input and size its view's
// (TerminalScreen).
import { useRef, type MutableRefObject } from 'react';
import { t } from '../i18n/index.ts';
import { quickOption } from '../model/approvals.ts';
import { MobileActionUncertainError, type MobileOpsClient } from '../ops/index.ts';
import { sessionKey, useMobileStore, type AttentionInboxItem } from '../state/mobileStore.ts';
import { errorText } from '../ui/errorText.ts';

export interface UseSessionActionsDeps {
  readonly opsRef: MutableRefObject<MobileOpsClient | null>;
  readonly setQueueError: (err: string | null) => void;
}

export function useSessionActions({ opsRef, setQueueError }: UseSessionActionsDeps) {
  const setPendingApproval = useMobileStore((s) => s.setPendingApproval);
  const markInboxSeenLocal = useMobileStore((s) => s.markInboxSeenLocal);
  /** The sequence number each chat was told seen up to. */
  const seenSentRef = useRef(new Map<string, number>());

  /** Answers the permission an inbox item waits on, with its allow or reject
   * option (read with the chat's state, never by replaying the chat). */
  const handleQuickApproval = (item: AttentionInboxItem, decision: 'approve' | 'deny') => {
    if (!item.approvalId || !item.chatId) return;
    const machineId = item.machineId;
    const chatId = item.chatId;
    const hint = useMobileStore.getState().pendingApprovals[sessionKey(machineId, chatId)];
    const optionId = hint?.approvalId === item.approvalId ? quickOption(hint, decision) : undefined;
    setQueueError(null);
    try {
      // What the user decided, in words, for the list of actions of unknown outcome.
      const summary = `${decision === 'approve' ? t('chat.approve') : t('chat.deny')} · ${hint?.title || item.title}`;
      const { promise } = opsRef.current!.submitApproval({ machineId, chatId, approvalId: item.approvalId, decision, optionId, summary });
      void promise
        .then((reply) => {
          if (reply.ok) setPendingApproval(machineId, chatId, null);
          else setQueueError(errorText(reply.error ?? 'approval_failed'));
        })
        .catch((err) => {
          if (!(err instanceof MobileActionUncertainError)) setQueueError(errorText(err));
        });
    } catch (err) {
      setQueueError(errorText(err));
    }
  };

  /** The chat was shown up to its stored event seq: the Hub hears it once. */
  const handleChatSeen = (machineId: string, chatId: string, seq: number) => {
    const key = sessionKey(machineId, chatId);
    markInboxSeenLocal(`chat:${machineId}:${chatId}`);
    if (seq <= (seenSentRef.current.get(key) ?? 0) || !opsRef.current?.connected) return;
    seenSentRef.current.set(key, seq);
    try {
      void opsRef.current.markInboxSeen(machineId, chatId, seq).promise.catch(() => {});
    } catch {
      seenSentRef.current.delete(key);
    }
  };

  return {
    handleQuickApproval,
    handleChatSeen,
  };
}
