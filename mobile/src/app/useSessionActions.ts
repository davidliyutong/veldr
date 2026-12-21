// What the user does outside a chat's page: the inbox's quick answer to a
// permission and marking a chat seen. A chat's own commands are its page's
// (ChatPage, the chat's source), a terminal's input and size its view's
// (TerminalScreen).
import { activeNamespace } from '../state/pairing.ts';
import { useEffect, useRef } from 'react';
import { t } from '../i18n/index.ts';
import { optionDecision, quickOption } from '../model/approvals.ts';
import { MobileActionUncertainError, type MobileOpsClient } from '../ops/index.ts';
import { samePairing } from '../storage/index.ts';
import { sessionKey, useMobileStore, type AttentionInboxItem } from '../state/mobileStore.ts';
import { errorText } from '../ui/errorText.ts';

export interface UseSessionActionsDeps {
  readonly ops: MobileOpsClient;
  readonly setQueueError: (err: string | null) => void;
}

export function useSessionActions({ ops, setQueueError }: UseSessionActionsDeps) {
  const setPendingApproval = useMobileStore((s) => s.setPendingApproval);
  const markInboxSeenLocal = useMobileStore((s) => s.markInboxSeenLocal);
  /** The sequence number each chat was told seen up to. */
  const seenSentRef = useRef(new Map<string, number>());
  useEffect(() => ops.onConnection(() => seenSentRef.current.clear()), [ops]);

  /** Answers the permission an inbox item waits on, with its allow or reject
   * option (read with the chat's state, never by replaying the chat), or the
   * option chosen (optionId, one of the permission's). Resolves once the Hub
   * answered or the outcome is unknown (kept with those actions); a refusal
   * is told in the list (queueError). */
  const handleQuickApproval = async (item: AttentionInboxItem, decision: 'approve' | 'deny', chosen?: string): Promise<void> => {
    if (!item.approval || !item.chatId) return;
    const machineId = item.machineId;
    const chatId = item.chatId;
    const state = useMobileStore.getState();
    const pairing = activeNamespace(state);
    const key = sessionKey(machineId, chatId);
    const hint = state.pendingApprovals[key];
    if (!pairing || item.hubId !== pairing.hubId || hint !== item.approval) return;
    const current = () => {
      const s = useMobileStore.getState();
      const active = activeNamespace(s);
      return (
        ops.connected &&
        s.connectionStatus === 'connected' &&
        !s.chatStates[machineId]?.[chatId]?.handedOverTo &&
        active &&
        samePairing(active, pairing) &&
        s.pendingApprovals[key] === hint
      );
    };
    const optionId = chosen ?? quickOption(hint, decision);
    const option = hint.options?.find((o) => o.optionId === chosen);
    if (!current() || (chosen !== undefined && optionDecision(hint.options ?? [], chosen) !== decision)) return;
    if (decision === 'approve' && !optionId && hint.options?.length) return;
    setQueueError(null);
    try {
      // What the user decided, in words, for the list of actions of unknown outcome.
      const said = option?.name || (decision === 'approve' ? t('chat.approve') : t('chat.deny'));
      const summary = `${said} · ${hint.title || item.title}`;
      const op = decision === 'approve' ? 'chat.approve' : 'chat.deny';
      const { promise } = ops.call(
        op,
        { machineId, chatId, approvalId: hint.approvalId, ...(optionId !== undefined ? { optionId } : {}) },
        { summary },
      );
      const reply = await promise;
      if (!current()) return;
      if (reply.ok) setPendingApproval(machineId, chatId, null);
      else setQueueError(errorText(reply.error ?? 'approval_failed'));
    } catch (err) {
      if (current() && !(err instanceof MobileActionUncertainError)) setQueueError(errorText(err));
    }
  };

  /** The chat was shown up to its stored event seq: the Hub hears it once. */
  const handleChatSeen = (machineId: string, chatId: string, seq: number) => {
    const key = sessionKey(machineId, chatId);
    markInboxSeenLocal(`chat:${machineId}:${chatId}`);
    if (seq <= (seenSentRef.current.get(key) ?? 0) || !ops.connected) return;
    seenSentRef.current.set(key, seq);
    try {
      void ops.call('inbox.markSeen', { machineId, chatId, seq }).promise.catch(() => {});
    } catch {
      seenSentRef.current.delete(key);
    }
  };

  return {
    handleQuickApproval,
    handleChatSeen,
  };
}
