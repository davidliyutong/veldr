// Bottom navigation bar for the Mobile PWA primary tabs.
import { Bell, FolderGit2, MessageSquare, Server, Terminal as TerminalIcon } from 'lucide-react';
import { t } from '../i18n/index.ts';
import type { MobileTab } from '../state/mobileStore.ts';

export interface BottomNavProps {
  readonly tab: MobileTab;
  readonly sessionTabTarget: 'chat' | 'terminal';
  readonly unreadAttention: number;
  readonly onSelectTab: (tab: MobileTab) => void;
}

export function BottomNav({ tab, sessionTabTarget, unreadAttention, onSelectTab }: BottomNavProps) {
  const isSessionTabActive = tab === 'chat' || tab === 'terminal';

  return (
    <nav className="bottom-nav" aria-label="Primary navigation">
      <button type="button" className={`nav-item ${tab === 'workspaces' ? 'active' : ''}`} onClick={() => onSelectTab('workspaces')}>
        <FolderGit2 size={19} />
        <span>{t('nav.workspaces')}</span>
      </button>

      <button type="button" className={`nav-item ${tab === 'inbox' ? 'active' : ''}`} onClick={() => onSelectTab('inbox')}>
        <Bell size={19} />
        <span>{t('nav.inbox')}</span>
        {unreadAttention > 0 && <span className="nav-badge">{unreadAttention > 99 ? '99+' : unreadAttention}</span>}
      </button>

      <button type="button" className={`nav-item ${isSessionTabActive ? 'active' : ''}`} onClick={() => onSelectTab(sessionTabTarget)}>
        {sessionTabTarget === 'terminal' ? <TerminalIcon size={19} /> : <MessageSquare size={19} />}
        <span>{sessionTabTarget === 'terminal' ? t('nav.terminal') : t('nav.chat')}</span>
      </button>

      <button type="button" className={`nav-item ${tab === 'hubs' ? 'active' : ''}`} onClick={() => onSelectTab('hubs')}>
        <Server size={19} />
        <span>{t('nav.hubs')}</span>
      </button>
    </nav>
  );
}
