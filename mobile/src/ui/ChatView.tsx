import { type FormEvent } from 'react';
import { Check, Send, ShieldAlert, X } from 'lucide-react';
import { t } from '../i18n/index.ts';
import type { MobileChatMessage } from '../state/mobileStore.ts';

export interface ChatViewProps {
  readonly chatId: string | null;
  readonly messages: readonly MobileChatMessage[];
  readonly draft: string;
  readonly connected: boolean;
  readonly queueError: string | null;
  readonly onDraftChange: (value: string) => void;
  readonly onSend: (text: string) => void;
  readonly onApprovalDecision: (approvalId: string, decision: 'approve' | 'deny') => void;
}

export function ChatView({ chatId, messages, draft, connected, queueError, onDraftChange, onSend, onApprovalDecision }: ChatViewProps) {
  const activeMessages = chatId ? messages.filter((m) => m.chatId === chatId) : messages;

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed) return;
    onSend(trimmed);
  };

  return (
    <>
      <div className="main-scroll">
        <div className="section-header">
          <h2 className="section-title">{t('chat.title')}</h2>
          {chatId && <span className="pill mono">{chatId}</span>}
        </div>

        <div className="chat-stream">
          {activeMessages.length === 0 ? (
            <div className="empty-state">{t('chat.empty')}</div>
          ) : (
            activeMessages.map((msg) => {
              if (msg.role === 'approval' && msg.approvalId) {
                const pending = !msg.approvalStatus || msg.approvalStatus === 'pending';
                return (
                  <div key={msg.id} className={`card ${pending ? 'urgent' : ''}`}>
                    <div className="card-head">
                      <div className="card-title">
                        <ShieldAlert size={15} />
                        <span>{t('chat.approvalPending')}</span>
                      </div>
                      {msg.approvalStatus === 'approved' && <span className="pill ok">{t('chat.approvalApproved')}</span>}
                      {msg.approvalStatus === 'denied' && <span className="pill danger">{t('chat.approvalDenied')}</span>}
                    </div>
                    <div className="card-body mono">{msg.text}</div>
                    {pending && (
                      <div className="btn-row">
                        <button
                          type="button"
                          className="btn sm approve"
                          disabled={!connected}
                          onClick={() => onApprovalDecision(msg.approvalId!, 'approve')}
                        >
                          <Check size={13} />
                          {t('chat.approve')}
                        </button>
                        <button
                          type="button"
                          className="btn sm danger"
                          disabled={!connected}
                          onClick={() => onApprovalDecision(msg.approvalId!, 'deny')}
                        >
                          <X size={13} />
                          {t('chat.deny')}
                        </button>
                      </div>
                    )}
                  </div>
                );
              }
              return (
                <div key={msg.id} className={`chat-bubble ${msg.role}`}>
                  {msg.text}
                </div>
              );
            })
          )}
        </div>
        {queueError && <div className="error-text">{queueError}</div>}
      </div>

      <form className="composer-bar" onSubmit={handleSubmit}>
        <input
          type="text"
          className="input"
          value={draft}
          onChange={(e) => onDraftChange(e.target.value)}
          placeholder={t('chat.composerPlaceholder')}
          aria-label={t('chat.composerPlaceholder')}
        />
        <button type="submit" className="btn primary" disabled={!connected || !draft.trim()}>
          <Send size={14} />
          {t('chat.send')}
        </button>
      </form>
    </>
  );
}
