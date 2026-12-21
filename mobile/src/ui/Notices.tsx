// What the app tells under a page's bar, only while there is something to
// tell: the active Hub's connection in trouble (with what to do), an agent
// that waits or finished while the user looked elsewhere, and what was just
// done (with its Undo where the app can put it back), for UNDO_MS.
import { activeNamespace } from '../state/pairing.ts';
import { useEffect } from 'react';
import { X } from 'lucide-react';
import { StatusDot } from '@workspace/ui/Badge';
import { IconButton } from '@workspace/ui/IconButton';
import { useApp } from '../app/context.ts';
import { navigate } from '../app/navigation.ts';
import { t } from '../i18n/index.ts';
import { hubLabel } from '../model/hubName.ts';
import { CONNECTION_STATUS, connectionStatusLabel } from '../model/status.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import { AgentDot } from './rows.tsx';
import './notices.css';

/** What a connection's failure needs of the user, where connecting again
 * cannot help: signing in again, or the Hub's page (to remove the pairing
 * and pair again, or to see the versions); null for one a retry may fix. */
function fixOf(message: string): 'signIn' | 'manage' | null {
  if (message === t('status.signInAgain')) return 'signIn';
  const manage = [
    'status.notPaired',
    'status.hubKeyMismatch',
    'status.deviceKeysMissing',
    'status.keyMaybeChanged',
    'status.versionMismatch',
  ] as const;
  return manage.some((k) => t(k) === message) ? 'manage' : null;
}

/** The active Hub's connection, unless it is connected. */
export function ConnectionNotice() {
  const { hub } = useApp();
  const status = useMobileStore((s) => s.connectionStatus);
  const message = useMobileStore((s) => s.statusMessage);
  const pairing = useMobileStore(activeNamespace);
  const pending = useMobileStore((s) => s.inboxPending);
  const syncing = useMobileStore((s) => s.syncing);
  if (!pairing) return null;
  if (status === 'connected')
    return pending ? (
      <div className="m-notice" role="status">
        <span className="m-notice-text">{t('connection.inboxPending')}</span>
        <button type="button" className="sm" disabled={syncing} onClick={() => void hub.syncAllHubData(true)}>
          {t('ui.refresh')}
        </button>
      </div>
    ) : null;
  const text = status === 'revoked' ? t('connection.revoked') : (message ?? t(`connection.${status}`, { hub: hubLabel(pairing) }));
  // A failure connecting again cannot fix: what the user does about it.
  const fix = message ? fixOf(message) : null;
  return (
    <div className="m-notice" role="status" data-connection={status}>
      <StatusDot status={CONNECTION_STATUS[status]} title={connectionStatusLabel(status)} />
      <span className="m-notice-text">{text}</span>
      {fix === 'signIn' && (
        <button type="button" className="sm" onClick={() => navigate({ page: 'menu', menu: 'hubs' })}>
          {t('auth.signIn')}
        </button>
      )}
      {fix === 'manage' && (
        <button
          type="button"
          className="sm"
          onClick={() => navigate({ page: 'menu', menu: 'hub', hubId: pairing.hubId, pairingKey: pairing.nsKey })}
        >
          {t('connection.manage')}
        </button>
      )}
      {(status === 'reconnecting' || (status === 'disconnected' && !fix)) && (
        <button type="button" className="sm" onClick={() => void hub.connectToHub(pairing)}>
          {status === 'disconnected' ? t('hubs.connect') : t('connection.retryNow')}
        </button>
      )}
      {status === 'revoked' && (
        <button
          type="button"
          className="sm"
          onClick={() => navigate({ page: 'menu', menu: 'hub', hubId: pairing.hubId, pairingKey: pairing.nsKey })}
        >
          {t('connection.manage')}
        </button>
      )}
    </div>
  );
}

/** An agent that waits for the user or finished, told as it happened. */
export function LiveBanner() {
  const { hub } = useApp();
  const banner = useMobileStore((s) => s.liveBanner);
  const setLiveBanner = useMobileStore((s) => s.setLiveBanner);
  if (!banner) return null;
  const open = () => {
    setLiveBanner(null);
    if (banner.source === 'chat' && banner.chatId) hub.openChatSession(banner.machineId, banner.chatId);
    else if (banner.source === 'terminal' && banner.terminal) hub.openTerminalSession(banner.machineId, banner.terminal);
  };
  return (
    <div className={`m-notice m-banner ${banner.kind}`} role="status">
      <AgentDot status={banner.kind} />
      <button type="button" className="m-notice-open" onClick={open}>
        <span className="m-notice-title ellipsis">{banner.title}</span>
        <span className="m-notice-sub ellipsis">{banner.subtitle}</span>
      </button>
      <IconButton icon={<X aria-hidden />} label={t('toast.dismiss')} onPress={() => setLiveBanner(null)} />
    </div>
  );
}

/** How long an Undo is offered. */
export const UNDO_MS = 8000;

/** What was just done: with its Undo where the app can put it back. */
export function UndoNotice() {
  const notice = useMobileStore((s) => s.undoNotice);
  const showUndo = useMobileStore((s) => s.showUndo);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => {
      if (useMobileStore.getState().undoNotice?.id === notice.id) showUndo(null);
    }, UNDO_MS);
    return () => clearTimeout(timer);
  }, [notice, showUndo]);
  if (!notice) return null;
  const undo = notice.undo;
  return (
    <div className="m-notice" role="status" data-notice={undo ? 'undo' : 'done'}>
      <span className="m-notice-text">{notice.text}</span>
      {undo && (
        <button
          type="button"
          className="sm"
          onClick={() => {
            showUndo(null);
            undo();
          }}
        >
          {t('ui.undo')}
        </button>
      )}
    </div>
  );
}

/** The notices under a page's bar. */
export function Notices() {
  return (
    <>
      <ConnectionNotice />
      <LiveBanner />
      <UndoNotice />
    </>
  );
}
