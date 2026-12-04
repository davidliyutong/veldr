// Top header bar, Hub connection status strip, and live agent transition banner.
import { Moon, ShieldCheck, Sun, X } from 'lucide-react';
import { APP_NAME } from '../brand.ts';
import { t, type Locale } from '../i18n/index.ts';
import type { LiveNotificationBanner } from '../state/mobileStore.ts';
import type { HubPairingRecord } from '../storage/index.ts';

export interface HeaderBarProps {
  readonly locale: Locale;
  readonly theme: 'dark' | 'light';
  readonly activePairing: HubPairingRecord | null;
  readonly connectionStatus: 'disconnected' | 'connecting' | 'reconnecting' | 'connected' | 'revoked';
  readonly transportKind: 'wss' | 'rtc' | null;
  readonly noiseVerified: boolean;
  readonly statusMessage: string | null;
  readonly liveBanner: LiveNotificationBanner | null;
  readonly onOpenHubs: () => void;
  readonly onToggleLocale: () => void;
  readonly onToggleTheme: () => void;
  readonly onOpenBannerTarget: (banner: LiveNotificationBanner) => void;
  readonly onDismissBanner: () => void;
}

export function HeaderBar({
  locale,
  theme,
  activePairing,
  connectionStatus,
  transportKind,
  noiseVerified,
  statusMessage,
  liveBanner,
  onOpenHubs,
  onToggleLocale,
  onToggleTheme,
  onOpenBannerTarget,
  onDismissBanner,
}: HeaderBarProps) {
  const isConnected = connectionStatus === 'connected';

  return (
    <>
      <header className="top-bar">
        <div className="brand-pill">
          <img className="brand-logo" src="/icon.svg" alt={APP_NAME} />
          <button type="button" className="hub-chip" onClick={onOpenHubs}>
            <span className={`status-dot ${connectionStatus}`} />
            <span>{activePairing ? activePairing.hubName : APP_NAME}</span>
          </button>
        </div>

        <div className="top-actions">
          <button type="button" className="icon-btn" aria-label={t('settings.language')} onClick={onToggleLocale}>
            {locale === 'en' ? '中文' : 'EN'}
          </button>
          <button type="button" className="icon-btn" aria-label={t('settings.theme')} onClick={onToggleTheme}>
            {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
          </button>
        </div>
      </header>

      <div className="connection-strip">
        <div className="badge-row">
          <span className={`pill ${isConnected ? 'ok' : connectionStatus === 'revoked' ? 'danger' : ''}`}>
            {t(`status.${connectionStatus}`)}
          </span>
          {transportKind && <span className="pill">{t(`status.transport.${transportKind}`)}</span>}
          {noiseVerified && (
            <span className="pill ok">
              <ShieldCheck size={11} />
              {t('status.noiseVerified')}
            </span>
          )}
        </div>
        {statusMessage && <span className="error-text">{statusMessage}</span>}
      </div>

      {liveBanner && (
        <div className={`live-banner ${liveBanner.kind}`} role="status">
          <div className="live-banner-body">
            <div className="live-banner-title">
              <span className={`status-dot ${liveBanner.kind}`} />
              <span>{liveBanner.title}</span>
            </div>
            <div className="live-banner-sub">{liveBanner.subtitle}</div>
          </div>
          <div className="live-banner-actions">
            <button type="button" className="btn sm primary" onClick={() => onOpenBannerTarget(liveBanner)}>
              {t('banner.open')}
            </button>
            <button type="button" className="icon-btn" aria-label={t('pair.cancel')} onClick={onDismissBanner}>
              <X size={14} />
            </button>
          </div>
        </div>
      )}
    </>
  );
}
