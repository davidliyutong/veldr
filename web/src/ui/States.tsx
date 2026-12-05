// What a list, page or panel shows instead of its content: nothing yet,
// still loading, or failed (with what to do about it).
import type { ReactNode } from 'react';
import { AlertTriangle } from 'lucide-react';
import { t } from '../i18n';
import { Spinner } from './Spinner';

/** Nothing to show: a line, and what to do about it. */
export function EmptyState({ icon, children, action }: { icon?: ReactNode; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty-note">
      {icon}
      <div>{children}</div>
      {action}
    </div>
  );
}

/** Still loading: a spinner and what is loading. */
export function LoadingState({ children }: { children?: ReactNode }) {
  return (
    <div className="ui-loading" role="status">
      <Spinner />
      <span>{children ?? t('ui.loading')}</span>
    </div>
  );
}

/** Failed: why, and a way to try again. */
export function ErrorState({ children, onRetry }: { children: ReactNode; onRetry?: () => void }) {
  return (
    <div className="callout error ui-error" role="alert">
      <AlertTriangle />
      <div className="ui-error-body">{children}</div>
      {onRetry && (
        <button type="button" className="sm" onClick={onRetry}>
          {t('ui.retry')}
        </button>
      )}
    </div>
  );
}
