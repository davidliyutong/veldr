import { useState } from 'react';
import { Bell, BellOff, Check, CheckCircle2, MessageSquare, Terminal as TerminalIcon, X } from 'lucide-react';
import { t } from '../i18n/index.ts';
import type { LocalNotificationPermission } from '../push/localNotify.ts';
import type { AttentionInboxItem } from '../state/mobileStore.ts';

export interface InboxViewProps {
  readonly items: readonly AttentionInboxItem[];
  readonly connected: boolean;
  readonly notificationPermission?: LocalNotificationPermission;
  readonly onEnableNotifications?: () => void;
  readonly onOpenChat: (chatId: string, machineId?: string) => void;
  readonly onOpenTerminal: (terminal: string, machineId?: string) => void;
  readonly onMarkSeen: (id: string) => void;
  readonly onQuickApproval: (item: AttentionInboxItem, decision: 'approve' | 'deny') => void;
}

export function InboxView({
  items,
  connected,
  notificationPermission,
  onEnableNotifications,
  onOpenChat,
  onOpenTerminal,
  onMarkSeen,
  onQuickApproval,
}: InboxViewProps) {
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

      {notificationPermission === 'default' && onEnableNotifications && (
        <div className="notify-prompt-bar">
          <div className="notify-prompt-text">
            <Bell size={14} />
            <span>{t('inbox.notifyPrompt')}</span>
          </div>
          <button type="button" className="btn sm primary" onClick={onEnableNotifications}>
            {t('inbox.notifyEnable')}
          </button>
        </div>
      )}
      {notificationPermission === 'denied' && (
        <div className="card-subtitle notify-denied-note">
          <BellOff size={12} />
          <span>{t('push.denied')}</span>
        </div>
      )}

      {visible.length === 0 ? (
        <div className="empty-state">{t('inbox.empty')}</div>
      ) : (
        visible.map((item) => {
          const urgent = !item.seen && (item.kind === 'blocked' || item.kind === 'approval');
          const isChat = Boolean(item.chatId);
          return (
            <article key={item.id} className={`card ${urgent ? 'urgent' : ''}`}>
              <div className="card-head">
                <div className="card-title">
                  <span className={`status-dot ${item.kind}`} />
                  <span>{item.displayAgent}</span>
                  <span className="pill source-pill">
                    {isChat ? <MessageSquare size={10} /> : <TerminalIcon size={10} />}
                    {isChat ? t('workspaces.sourceChat') : t('workspaces.sourceTerminal')}
                  </span>
                </div>
                <span className={`pill ${urgent ? 'danger' : item.kind === 'done' ? 'ok' : ''}`}>{t(`inbox.status.${item.kind}`)}</span>
              </div>
              <div className="card-subtitle">
                {item.machineLabel} · {item.title}
              </div>
              {item.body && <div className="card-body mono">{item.body}</div>}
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
                  <button type="button" className="btn sm primary" onClick={() => onOpenChat(item.chatId!, item.machineId)}>
                    <MessageSquare size={13} />
                    {t('inbox.openChat')}
                  </button>
                )}
                {item.terminal && (
                  <button type="button" className="btn sm primary" onClick={() => onOpenTerminal(item.terminal!, item.machineId)}>
                    <TerminalIcon size={13} />
                    {t('inbox.openTerminal')}
                  </button>
                )}
                {!item.seen && item.kind === 'done' && (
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
