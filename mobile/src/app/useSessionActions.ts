// Interactive session command handlers (chat prompt, approvals, questions, cancel, terminal input/resize).
import type { MutableRefObject } from 'react';
import { t } from '../i18n/index.ts';
import { BoundedQueueFullError, MobileActionUncertainError, type MobileOpsClient } from '../ops/index.ts';
import { sessionKey, useMobileStore, type AttentionInboxItem } from '../state/mobileStore.ts';
import type { VtScreen } from '../terminal/vtScreen.ts';

export interface UseSessionActionsDeps {
  readonly opsRef: MutableRefObject<MobileOpsClient | null>;
  readonly vtScreensRef: MutableRefObject<Map<string, VtScreen>>;
  readonly setQueueError: (err: string | null) => void;
}

export function useSessionActions({ opsRef, vtScreensRef, setQueueError }: UseSessionActionsDeps) {
  const selectedChatId = useMobileStore((s) => s.selectedChatId);
  const selectedChatMachineId = useMobileStore((s) => s.selectedChatMachineId);
  const selectedTerminalId = useMobileStore((s) => s.selectedTerminalId);
  const selectedTerminalMachineId = useMobileStore((s) => s.selectedTerminalMachineId);
  const terminals = useMobileStore((s) => s.terminals);
  const addOptimisticChatPrompt = useMobileStore((s) => s.addOptimisticChatPrompt);
  const setChatDraft = useMobileStore((s) => s.setChatDraft);
  const updateApprovalStatus = useMobileStore((s) => s.updateApprovalStatus);
  const setPendingApproval = useMobileStore((s) => s.setPendingApproval);
  const updateQuestionStatus = useMobileStore((s) => s.updateQuestionStatus);
  const setTerminalViewMeta = useMobileStore((s) => s.setTerminalViewMeta);

  const handleSendChat = (text: string) => {
    const chatId = selectedChatId ?? 'default';
    const machineId = selectedChatMachineId ?? 'local';
    const clientId = `mc_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`;
    setQueueError(null);
    try {
      const { promise } = opsRef.current!.sendChatMessage(chatId, text, machineId, clientId);
      addOptimisticChatPrompt(machineId, chatId, text, clientId);
      setChatDraft(chatId, '');
      void promise
        .then((reply) => {
          if (!reply.ok) setQueueError(reply.error ?? 'send_failed');
        })
        .catch((err) => {
          if (!(err instanceof MobileActionUncertainError)) {
            setQueueError(err instanceof Error ? err.message : String(err));
          }
        });
    } catch (err) {
      setQueueError(err instanceof BoundedQueueFullError ? t('chat.queueFull') : String(err));
    }
  };

  const handleApproval = (
    approvalId: string,
    decision: 'approve' | 'deny',
    chatId = selectedChatId ?? 'default',
    machineId = selectedChatMachineId ?? 'local',
    optionId?: string,
  ) => {
    setQueueError(null);
    try {
      const { promise } = opsRef.current!.submitApproval({ machineId, chatId, approvalId, decision, optionId });
      void promise
        .then((reply) => {
          if (reply.ok) {
            updateApprovalStatus(approvalId, decision === 'approve' ? 'approved' : 'denied', { machineId, chatId });
            setPendingApproval(machineId, chatId, null);
          } else {
            setQueueError(reply.error ?? 'approval_failed');
          }
        })
        .catch((err) => {
          if (err instanceof MobileActionUncertainError) {
            updateApprovalStatus(approvalId, 'uncertain', { machineId, chatId });
          } else {
            setQueueError(err instanceof Error ? err.message : String(err));
          }
        });
    } catch (err) {
      setQueueError(err instanceof BoundedQueueFullError ? t('chat.queueFull') : String(err));
    }
  };

  const handleAnswerQuestion = (questionId: string, answers: Record<string, string[]>, cancelled = false) => {
    const chatId = selectedChatId;
    const machineId = selectedChatMachineId;
    if (!chatId || !machineId) return;
    setQueueError(null);
    try {
      const { promise } = opsRef.current!.answerQuestion({ machineId, chatId, questionId, answers, cancelled });
      void promise
        .then((reply) => {
          if (reply.ok) {
            updateQuestionStatus(machineId, chatId, questionId, cancelled ? 'cancelled' : 'answered', answers);
          } else {
            setQueueError(reply.error ?? 'answer_failed');
          }
        })
        .catch((err) => {
          if (err instanceof MobileActionUncertainError) {
            updateQuestionStatus(machineId, chatId, questionId, 'uncertain');
          } else {
            setQueueError(err instanceof Error ? err.message : String(err));
          }
        });
    } catch (err) {
      setQueueError(err instanceof BoundedQueueFullError ? t('chat.queueFull') : String(err));
    }
  };

  const handleCancelTurn = () => {
    if (!selectedChatId || !selectedChatMachineId) return;
    try {
      void opsRef.current!.cancelChat(selectedChatMachineId, selectedChatId).promise.catch(() => {});
    } catch {
      // ignore
    }
  };

  const handleQuickApproval = (item: AttentionInboxItem, decision: 'approve' | 'deny') => {
    if (!item.approvalId) return;
    handleApproval(item.approvalId, decision, item.chatId ?? 'default', item.machineId);
  };

  const handleTerminalInput = (terminalId: string, data: string) => {
    setQueueError(null);
    const pane = terminals.find((term) => term.id === terminalId);
    const machineId = selectedTerminalMachineId ?? pane?.machineId ?? 'local';
    try {
      const { promise } = opsRef.current!.sendTerminalInput(machineId, terminalId, data);
      void promise.catch((err) => {
        if (!(err instanceof MobileActionUncertainError)) {
          setQueueError(err instanceof Error ? err.message : String(err));
        }
      });
    } catch (err) {
      setQueueError(err instanceof BoundedQueueFullError ? t('terminal.queueFull') : String(err));
    }
  };

  const handleFitTerminalToPhone = () => {
    if (!selectedTerminalId || !selectedTerminalMachineId) return;
    const widthPx = typeof window !== 'undefined' ? Math.min(window.innerWidth - 48, 680) : 340;
    const fitCols = Math.max(40, Math.min(120, Math.floor(widthPx / 6.8)));
    const fitRows = 28;
    const key = sessionKey(selectedTerminalMachineId, selectedTerminalId);
    const screen = vtScreensRef.current.get(key);
    if (screen) screen.resize(fitCols, fitRows);
    setTerminalViewMeta(selectedTerminalMachineId, selectedTerminalId, { cols: fitCols, rows: fitRows, bumpVersion: true });
    try {
      void opsRef.current!.resizeTerminal(selectedTerminalMachineId, selectedTerminalId, fitCols, fitRows).promise.catch(() => {});
    } catch {
      // ignore
    }
  };

  return {
    handleSendChat,
    handleApproval,
    handleAnswerQuestion,
    handleCancelTurn,
    handleQuickApproval,
    handleTerminalInput,
    handleFitTerminalToPhone,
  };
}
