import { useState } from 'react';
import { Check, CheckCircle2, MessageSquare, Terminal as TerminalIcon, X } from 'lucide-react';
import { t } from '../i18n/index.ts';
import type { AttentionInboxItem } from '../state/mobileStore.ts';

export interface InboxViewProps {
  readonly items: readonly AttentionInboxItem[];
  readonly connected: boolean;
  readonly onOpenChat: (chatId: string) => void;
  readonly onOpenTerminal: (terminal: string) => void;
  readonly onMarkSeen: (id: string) => void;
  readonly onQuickApproval: (item: AttentionInboxItem, decision: 'approve' | 'deny') => void;
}

export function InboxView({ items, connected, onOpenChat, onOpenTerminal, onMarkSeen, onQuickApproval }: InboxViewProps) {
  const [filter, setFilter] = useState<'all' | 'blocked' | 'done'>('all');

  const visible = items.filter((item) => {
    if (filter === 'blocked') return item.kind === 'blocked' || item.kind === 'approval';
    if (filter === 'done') return item.kind === 'done';
    return true;
  });

  return (
    <div className="main-scroll">
      <div className="section-header">
        <h2 className="section-title">{t('inbox.title')}</h2>
        <div className="filter-row">
          <button type="button" className={`filter-chip ${filter === 'all' ? 'active' : ''}`} onClick={() => setFilter('all')}>
            {t('inbox.filterAll')}
          </button>
          <button type="button" className={`filter-chip ${filter === 'blocked' ? 'active' : ''}`} onClick={() => setFilter('blocked')}>
            {t('inbox.filterBlocked')}
          </button>
          <button type="button" className={`filter-chip ${filter === 'done' ? 'active' : ''}`} onClick={() => setFilter('done')}>
            {t('inbox.filterDone')}
          </button>
        </div>
      </div>

      {visible.length === 0 ? (
        <div className="empty-state">{t('inbox.empty')}</div>
      ) : (
        visible.map((item) => {
          const urgent = !item.seen && (item.kind === 'blocked' || item.kind === 'approval');
          return (
            <article key={item.id} className={`card ${urgent ? 'urgent' : ''}`}>
              <div className="card-head">
                <div className="card-title">
                  <span className={`status-dot ${item.kind}`} />
                  <span>{item.displayAgent}</span>
                </div>
                <span className={`pill ${urgent ? 'danger' : item.kind === 'done' ? 'ok' : ''}`}>{t(`inbox.status.${item.kind}`)}</span>
              </div>
              <div className="card-subtitle">
                {item.machineLabel} · {item.title}
              </div>
              {item.body && <div className="card-body">{item.body}</div>}
              <div className="btn-row">
                {item.kind === 'approval' && item.approvalId && (
                  <>
                    <button type="button" className="btn sm approve" disabled={!connected} onClick={() => onQuickApproval(item, 'approve')}>
                      <Check size={13} />
                      {t('chat.approve')}
                    </button>
                    <button type="button" className="btn sm danger" disabled={!connected} onClick={() => onQuickApproval(item, 'deny')}>
                      <X size={13} />
                      {t('chat.deny')}
                    </button>
                  </>
                )}
                {item.chatId && (
                  <button type="button" className="btn sm" onClick={() => onOpenChat(item.chatId!)}>
                    <MessageSquare size={13} />
                    {t('inbox.openChat')}
                  </button>
                )}
                {item.terminal && (
                  <button type="button" className="btn sm" onClick={() => onOpenTerminal(item.terminal!)}>
                    <TerminalIcon size={13} />
                    {t('inbox.openTerminal')}
                  </button>
                )}
                {!item.seen && (
                  <button type="button" className="btn sm" onClick={() => onMarkSeen(item.id)}>
                    <CheckCircle2 size={13} />
                    {t('inbox.markSeen')}
                  </button>
                )}
              </div>
            </article>
          );
        })
      )}
    </div>
  );
}
