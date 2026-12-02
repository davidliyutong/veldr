import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, Check, HelpCircle, Send, ShieldAlert, Square, Wrench, X } from 'lucide-react';
import { t } from '../i18n/index.ts';
import type { ChatTimelineItem, ChatTimelineState, QuestionPromptItem } from '../model/chatTimeline.ts';
import { displayAgentName, type AgentStatus } from '../model/workspaces.ts';
import type { MobileChatMessage } from '../state/mobileStore.ts';

export interface ChatViewProps {
  readonly chatId: string | null;
  readonly title?: string;
  readonly agentKind?: string;
  readonly status?: AgentStatus;
  readonly workspaceTitle?: string;
  readonly timeline?: ChatTimelineState | null;
  readonly messages: readonly MobileChatMessage[];
  readonly draft: string;
  readonly connected: boolean;
  readonly queueError: string | null;
  readonly onBack?: () => void;
  readonly onDraftChange: (value: string) => void;
  readonly onSend: (text: string) => void;
  readonly onCancelTurn?: () => void;
  readonly onApprovalDecision: (approvalId: string, decision: 'approve' | 'deny', optionId?: string) => void;
  readonly onAnswerQuestion?: (questionId: string, answers: Record<string, string[]>, cancelled?: boolean) => void;
}

function QuestionCard({
  item,
  connected,
  onSubmit,
}: {
  readonly item: Extract<ChatTimelineItem, { kind: 'question' }>;
  readonly connected: boolean;
  readonly onSubmit: (answers: Record<string, string[]>, cancelled?: boolean) => void;
}) {
  const [selected, setSelected] = useState<Record<string, string[]>>({});
  const [otherText, setOtherText] = useState<Record<string, string>>({});
  const pending = item.status === 'pending';

  const toggleOption = (q: QuestionPromptItem, label: string) => {
    setSelected((prev) => {
      const cur = prev[q.id] ?? [];
      if (q.multiSelect) {
        return { ...prev, [q.id]: cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label] };
      }
      return { ...prev, [q.id]: cur.includes(label) ? [] : [label] };
    });
  };

  const handleConfirm = () => {
    const out: Record<string, string[]> = {};
    for (const q of item.questions) {
      const picks = [...(selected[q.id] ?? [])];
      const custom = (otherText[q.id] ?? '').trim();
      if (custom) picks.push(custom);
      if (picks.length > 0) out[q.id] = picks;
    }
    onSubmit(out, false);
  };

  const canSubmit = item.questions.some((q) => (selected[q.id]?.length ?? 0) > 0 || Boolean((otherText[q.id] ?? '').trim()));

  return (
    <div className={`card ${pending ? 'urgent' : ''}`}>
      <div className="card-head">
        <div className="card-title">
          <HelpCircle size={15} />
          <span>{t('chat.questionPending')}</span>
        </div>
        {item.status === 'answered' && <span className="pill ok">{t('chat.questionAnswered')}</span>}
        {item.status === 'cancelled' && <span className="pill">{t('chat.questionSkipped')}</span>}
      </div>

      {item.questions.map((q) => (
        <div key={q.id} className="question-block">
          {q.header && <span className="pill">{q.header}</span>}
          <div className="card-body">{q.question}</div>
          {pending && q.options && q.options.length > 0 && (
            <div className="question-options">
              {q.options.map((opt) => {
                const active = (selected[q.id] ?? []).includes(opt.label);
                return (
                  <button
                    key={opt.label}
                    type="button"
                    className={`filter-chip question-opt ${active ? 'active' : ''}`}
                    onClick={() => toggleOption(q, opt.label)}
                  >
                    <span>{opt.label}</span>
                    {opt.description && <span className="question-opt-desc">{opt.description}</span>}
                  </button>
                );
              })}
            </div>
          )}
          {pending && (q.allowOther || !q.options || q.options.length === 0) && (
            <input
              type="text"
              className="input"
              value={otherText[q.id] ?? ''}
              onChange={(e) => setOtherText((prev) => ({ ...prev, [q.id]: e.target.value }))}
              placeholder={t('chat.questionOtherPlaceholder')}
            />
          )}
          {!pending && item.answers?.[q.id] && <div className="card-subtitle">{item.answers[q.id]!.join(', ')}</div>}
        </div>
      ))}

      {pending && (
        <div className="btn-row">
          <button type="button" className="btn sm primary" disabled={!connected || !canSubmit} onClick={handleConfirm}>
            <Check size={13} />
            {t('chat.questionSubmit')}
          </button>
          <button type="button" className="btn sm" disabled={!connected} onClick={() => onSubmit({}, true)}>
            <X size={13} />
            {t('chat.questionSkip')}
          </button>
        </div>
      )}
    </div>
  );
}

export function ChatView({
  chatId,
  title,
  agentKind,
  status,
  workspaceTitle,
  timeline,
  messages,
  draft,
  connected,
  queueError,
  onBack,
  onDraftChange,
  onSend,
  onCancelTurn,
  onApprovalDecision,
  onAnswerQuestion,
}: ChatViewProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);

  const timelineItems = timeline?.items ?? [];
  const legacyMessages = chatId ? messages.filter((m) => m.chatId === chatId) : messages;
  const useRich = timelineItems.length > 0 || (timeline != null && legacyMessages.length === 0);
  const busy = timeline?.busy === true || status === 'working';
  const headingTitle = title || timeline?.title || (agentKind ? displayAgentName(agentKind) : t('chat.title'));
  const agentLabel = agentKind || timeline?.agentKind ? displayAgentName(agentKind || timeline?.agentKind) : null;

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [timelineItems.length, timelineItems[timelineItems.length - 1], legacyMessages.length]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed) return;
    stickToBottomRef.current = true;
    onSend(trimmed);
  };

  return (
    <>
      <div className="main-scroll" ref={scrollRef} onScroll={handleScroll}>
        {onBack && (
          <div className="subview-bar">
            <button type="button" className="btn sm" onClick={onBack}>
              <ArrowLeft size={14} />
              {workspaceTitle || t('workspaces.back')}
            </button>
            <div className="badge-row">
              {agentLabel && <span className="pill">{agentLabel}</span>}
              {status === 'blocked' && <span className="pill danger">{t('workspaces.agentStatus.blocked')}</span>}
              {busy && status !== 'blocked' && <span className="pill warn">{t('workspaces.agentStatus.working')}</span>}
              {busy && onCancelTurn && connected && (
                <button type="button" className="btn sm danger" onClick={onCancelTurn}>
                  <Square size={11} />
                  {t('chat.stop')}
                </button>
              )}
            </div>
          </div>
        )}

        <div className="section-header">
          <h2 className="section-title clamp-1">{headingTitle}</h2>
          {!onBack && chatId && <span className="pill mono">{chatId}</span>}
        </div>

        <div className="chat-stream">
          {!chatId ? (
            <div className="empty-state">{t('chat.empty')}</div>
          ) : useRich ? (
            timelineItems.length === 0 ? (
              <div className="empty-state">{busy ? t('workspaces.agentStatus.working') : t('chat.emptyThread')}</div>
            ) : (
              timelineItems.map((item) => {
                if (item.kind === 'user') {
                  return (
                    <div key={item.id} className="chat-bubble user">
                      {item.text}
                      {item.queued && <div className="bubble-meta">{t('chat.queued')}</div>}
                    </div>
                  );
                }
                if (item.kind === 'agent') {
                  return (
                    <div key={item.id} className={`chat-bubble agent ${item.live ? 'streaming' : ''}`}>
                      {item.text}
                    </div>
                  );
                }
                if (item.kind === 'tool') {
                  const statusClass = item.status === 'failed' ? 'danger' : item.status === 'completed' ? 'ok' : 'warn';
                  return (
                    <div key={item.id} className="tool-row">
                      <div className="tool-row-head">
                        <Wrench size={12} />
                        <span className="tool-row-title">{item.title}</span>
                        <span className={`pill ${statusClass}`}>{item.status}</span>
                      </div>
                      {item.detail && <div className="tool-row-detail mono">{item.detail}</div>}
                    </div>
                  );
                }
                if (item.kind === 'approval') {
                  const pending = item.status === 'pending';
                  return (
                    <div key={item.id} className={`card ${pending ? 'urgent' : ''}`}>
                      <div className="card-head">
                        <div className="card-title">
                          <ShieldAlert size={15} />
                          <span>{item.title || t('chat.approvalPending')}</span>
                        </div>
                        {item.status === 'approved' && <span className="pill ok">{item.outcomeLabel || t('chat.approvalApproved')}</span>}
                        {item.status === 'denied' && <span className="pill danger">{item.outcomeLabel || t('chat.approvalDenied')}</span>}
                        {item.status === 'uncertain' && <span className="pill warn">{t('chat.approvalUncertain')}</span>}
                      </div>
                      {item.detail && <div className="card-body mono">{item.detail}</div>}
                      {pending && (
                        <div className="btn-row">
                          {item.options.length > 0 ? (
                            item.options.map((opt) => {
                              const isReject = opt.kind.startsWith('reject');
                              const isAllowOnce = opt.kind === 'allow_once';
                              return (
                                <button
                                  key={opt.optionId}
                                  type="button"
                                  className={`btn sm ${isReject ? 'danger' : isAllowOnce ? 'approve' : ''}`}
                                  disabled={!connected}
                                  onClick={() => onApprovalDecision(item.approvalId, isReject ? 'deny' : 'approve', opt.optionId)}
                                >
                                  {isReject ? <X size={13} /> : <Check size={13} />}
                                  {opt.name}
                                </button>
                              );
                            })
                          ) : (
                            <>
                              <button
                                type="button"
                                className="btn sm approve"
                                disabled={!connected}
                                onClick={() => onApprovalDecision(item.approvalId, 'approve')}
                              >
                                <Check size={13} />
                                {t('chat.approve')}
                              </button>
                              <button
                                type="button"
                                className="btn sm danger"
                                disabled={!connected}
                                onClick={() => onApprovalDecision(item.approvalId, 'deny')}
                              >
                                <X size={13} />
                                {t('chat.deny')}
                              </button>
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  );
                }
                if (item.kind === 'question') {
                  return (
                    <QuestionCard
                      key={item.id}
                      item={item}
                      connected={connected}
                      onSubmit={(answers, cancelled) => onAnswerQuestion?.(item.questionId, answers, cancelled)}
                    />
                  );
                }
                return (
                  <div key={item.id} className="card urgent">
                    <div className="error-text">{item.text}</div>
                  </div>
                );
              })
            )
          ) : (
            legacyMessages.map((msg) => {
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
          disabled={!chatId}
        />
        <button type="submit" className="btn primary" disabled={!connected || !chatId || !draft.trim()}>
          <Send size={14} />
          {t('chat.send')}
        </button>
      </form>
    </>
  );
}
