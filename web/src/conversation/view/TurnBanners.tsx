// Conversation timeline boundary controls, working/loading/empty banners, jump-to-latest button, and spoken live region.
import { ArrowDown, MessagesSquare } from 'lucide-react';
import { t } from '../../i18n';
import { spokenText } from '../format';
import { blocksText, type Item } from '../model';

/** The most of the agent's last message read out. */
const SPOKEN = 2000;

export function TimelineHeader({
  hasItems,
  atStart,
  canLoadEarlier,
  hasEarlier,
  earlier,
  unknown,
  onLoadEarlier,
}: {
  hasItems: boolean;
  atStart: boolean;
  canLoadEarlier: boolean;
  hasEarlier: boolean;
  earlier: 'idle' | 'loading' | 'none';
  unknown: number;
  onLoadEarlier: () => void;
}) {
  if (!hasItems || !atStart) return null;
  return (
    <>
      {canLoadEarlier && hasEarlier && earlier !== 'none' && (
        <div className="conv-earlier">
          <button type="button" className="ghost sm" disabled={earlier === 'loading'} onClick={onLoadEarlier}>
            {earlier === 'loading' ? t('conversation.loadingEarlier') : t('conversation.loadEarlier')}
          </button>
        </div>
      )}
      {unknown > 0 && <div className="conv-unknown">{t('conversation.unknown', { n: unknown })}</div>}
    </>
  );
}

export function TimelineFooter({
  agent,
  itemCount,
  atEndOfList,
  hasLater,
  canLoadLater,
  later,
  loading,
  working,
  state,
  activity,
  unknown,
  onLoadLater,
}: {
  agent: string;
  itemCount: number;
  atEndOfList: boolean;
  hasLater: boolean;
  canLoadLater: boolean;
  later: 'idle' | 'loading';
  loading: boolean;
  working: boolean;
  state?: string;
  activity: string;
  unknown: number;
  onLoadLater: () => void;
}) {
  return (
    <>
      {itemCount > 0 && atEndOfList && hasLater && canLoadLater && (
        <div className="conv-later">
          <button type="button" className="ghost sm" disabled={later === 'loading'} onClick={onLoadLater}>
            {later === 'loading' ? t('conversation.loadingLater') : t('conversation.loadLater')}
          </button>
        </div>
      )}
      {(working || state === 'starting') && !hasLater && (
        <div className="conv-working" role="status">
          <span className="dot dot-working" aria-hidden />
          {activity}
        </div>
      )}
      {itemCount === 0 && loading && (
        <div className="empty-note conv-empty" role="status">
          <div>{t('conversation.loading')}</div>
        </div>
      )}
      {itemCount === 0 && !loading && !working && state !== 'starting' && (
        <div className="empty-note conv-empty">
          <MessagesSquare aria-hidden />
          <div className="conv-empty-title">{agent}</div>
          <div>{t('conversation.empty', { agent })}</div>
          {unknown > 0 && <div className="conv-unknown">{t('conversation.unknown', { n: unknown })}</div>}
        </div>
      )}
    </>
  );
}

export function JumpToLatestButton({ show, onClick }: { show: boolean; onClick: () => void }) {
  if (!show) return null;
  return (
    <button type="button" className="conv-jump" onClick={onClick}>
      <ArrowDown aria-hidden />
      {t('conversation.jumpToLatest')}
    </button>
  );
}

export function SpokenLiveRegion({ items, waiting, agent }: { items: readonly Item[]; waiting: boolean; agent: string }) {
  // What is read out: that the agent waits for an answer, else its last
  // message once it is whole.
  let spoken = '';
  if (waiting) spoken = t('conversation.waiting', { agent });
  else
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it.kind !== 'message') continue;
      if (it.role === 'agent' && !it.live) spoken = spokenText(blocksText(it.content)).slice(0, SPOKEN);
      break;
    }
  return (
    <div className="conv-sr" aria-live="polite">
      {spoken}
    </div>
  );
}
