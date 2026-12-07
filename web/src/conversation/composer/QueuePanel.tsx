// Queued messages list rendered above the composer box with steer, edit, withdraw, and clear-all actions.
import { ArrowUp, Clock, Copy, FileText, Image as ImageIcon, Pencil, X, Zap } from 'lucide-react';
import { openMenu, type MenuEntry } from '../../contextMenu';
import { t } from '../../i18n';
import { Badge } from '../../ui/Badge';
import { copyWithFeedback } from '../../ui/toast';
import { conversationHost } from '../host';
import { blocksText, type QueuedMessage } from '../model';
import { baseNameOf } from './drafts';

export function QueuePanel({
  queued,
  steeringId,
  canCancelQueued,
  canSteerQueued,
  canSteer,
  onClearAll,
  onSteer,
  onEdit,
  onCancel,
}: {
  queued: readonly QueuedMessage[];
  steeringId: string | undefined;
  canCancelQueued: boolean;
  canSteerQueued: boolean;
  canSteer: boolean;
  onClearAll: () => void;
  onSteer: (q: QueuedMessage) => void;
  onEdit: (q: QueuedMessage) => void;
  onCancel: (q: QueuedMessage) => void;
}) {
  if (queued.length === 0) return null;
  return (
    <div className="conv-queued" role="list" aria-label={t('conversation.queued.label')}>
      <div className="conv-queued-head">
        <Clock aria-hidden />
        <span>{t('conversation.queued.heading', { n: queued.length })}</span>
        {canCancelQueued && queued.length > 1 && (
          <button type="button" className="ghost conv-queued-clear" onClick={onClearAll}>
            {t('conversation.queued.clearAll')}
          </button>
        )}
      </div>
      {queued.map((q) => {
        const qText = blocksText(q.content).trim();
        const images = q.content.filter((b) => b.type === 'image').length;
        const fileLinks = q.content.filter((b) => b.type === 'resource_link');
        const isSteering = steeringId === q.message;
        const steered = !!q.steered;
        return (
          <div
            key={q.message}
            className="conv-queued-item"
            role="listitem"
            data-message={q.message}
            onContextMenu={(e) => {
              // Where the client draws menus of its own (the desktop app's):
              // its text copied, and what its buttons do.
              if (!conversationHost.transcriptMenu) return;
              const entries: MenuEntry[] = [];
              if (qText)
                entries.push({ label: t('conversation.queued.copyText'), icon: <Copy />, run: () => void copyWithFeedback(qText) });
              if (canSteerQueued && !steered && !isSteering)
                entries.push({
                  label: canSteer ? t('conversation.queued.menuSteer') : t('conversation.queued.menuInterrupt'),
                  run: () => onSteer(q),
                });
              if (canCancelQueued && !isSteering)
                entries.push(
                  { label: t('conversation.queued.menuEdit'), icon: <Pencil />, run: () => onEdit(q) },
                  { label: t('conversation.queued.menuWithdraw'), icon: <X />, run: () => onCancel(q) },
                );
              openMenu(e, entries);
            }}
          >
            <div className="conv-queued-body">
              <span className="conv-queued-text" title={qText}>
                {qText ||
                  (images > 0 ? t('conversation.queued.images', { n: images }) : t('conversation.queued.files', { n: fileLinks.length }))}
              </span>
              {(images > 0 || fileLinks.length > 0) && qText !== '' && (
                <div className="conv-queued-meta">
                  {images > 0 && (
                    <span className="conv-queued-chip">
                      <ImageIcon aria-hidden />
                      <span>{t('conversation.queued.images', { n: images })}</span>
                    </span>
                  )}
                  {fileLinks.map((b, i) => (
                    <span key={`${b.uri}-${i}`} className="conv-queued-chip ellipsis" title={b.name}>
                      <FileText aria-hidden />
                      <span className="ellipsis">{baseNameOf(b.name)}</span>
                    </span>
                  ))}
                </div>
              )}
            </div>
            <div className="conv-queued-aside">
              <Badge
                tone={isSteering || steered ? 'accent' : 'neutral'}
                className="conv-queued-tag"
                data-steering={isSteering || steered ? '' : undefined}
              >
                {steered ? t('conversation.queued.steered') : isSteering ? t('conversation.queued.steering') : t('conversation.queued.tag')}
              </Badge>
              {(canCancelQueued || canSteerQueued) && (
                <div className="conv-queued-actions">
                  {canSteerQueued && !steered && (
                    <button
                      type="button"
                      className="ghost sm icon"
                      data-action="steer"
                      disabled={isSteering}
                      aria-label={t('conversation.queued.steer', { text: qText.slice(0, 60) })}
                      title={canSteer ? t('conversation.queued.steerHint') : t('conversation.queued.interruptHint')}
                      onClick={() => onSteer(q)}
                    >
                      {canSteer ? <Zap aria-hidden /> : <ArrowUp aria-hidden />}
                    </button>
                  )}
                  {canCancelQueued && (
                    <button
                      type="button"
                      className="ghost sm icon"
                      data-action="edit"
                      disabled={isSteering}
                      aria-label={t('conversation.queued.edit', { text: qText.slice(0, 60) })}
                      title={t('conversation.queued.editHint')}
                      onClick={() => onEdit(q)}
                    >
                      <Pencil aria-hidden />
                    </button>
                  )}
                  {canCancelQueued && (
                    <button
                      type="button"
                      className="ghost sm icon"
                      data-action="withdraw"
                      disabled={isSteering}
                      aria-label={t('conversation.queued.cancel', { text: qText.slice(0, 60) })}
                      title={t('conversation.queued.cancelHint')}
                      onClick={() => onCancel(q)}
                    >
                      <X aria-hidden />
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
