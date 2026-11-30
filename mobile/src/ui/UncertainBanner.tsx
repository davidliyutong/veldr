import { AlertTriangle, RefreshCw, X } from 'lucide-react';
import { t } from '../i18n/index.ts';
import type { UncertainActionRecord } from '../storage/idb.ts';

export interface UncertainBannerProps {
  readonly items: readonly UncertainActionRecord[];
  readonly connected: boolean;
  readonly onExplicitRetry: (actionId: string) => void;
  readonly onDismiss: (actionId: string) => void;
}

export function UncertainBanner({ items, connected, onExplicitRetry, onDismiss }: UncertainBannerProps) {
  if (items.length === 0) return null;

  return (
    <section className="uncertain-banner" role="alert" aria-live="polite">
      <div className="uncertain-banner-head">
        <AlertTriangle size={15} />
        <span>{t('uncertain.bannerTitle', { count: items.length })}</span>
      </div>
      <p className="uncertain-banner-desc">{t('uncertain.bannerBody')}</p>
      {items.map((item) => (
        <div key={item.id} className="uncertain-item">
          <div className="uncertain-item-meta">
            <span>{t(`uncertain.kind.${item.kind}`)}</span>
            <span className="mono">{item.targetId || item.id}</span>
          </div>
          <div className="uncertain-item-summary">{item.summary}</div>
          <div className="btn-row">
            <button type="button" className="btn sm primary" disabled={!connected} onClick={() => onExplicitRetry(item.id)}>
              <RefreshCw size={12} />
              {t('uncertain.retryExplicit')}
            </button>
            <button type="button" className="btn sm" onClick={() => onDismiss(item.id)}>
              <X size={12} />
              {t('uncertain.dismiss')}
            </button>
          </div>
        </div>
      ))}
    </section>
  );
}
