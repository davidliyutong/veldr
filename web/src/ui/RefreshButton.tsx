// Refresh, saying how it went: it turns while it runs, then tells when
// the content was updated or why it could not be, beside the button. When
// refreshing cannot change what is shown (its source is not there), say
// so with note and offer the real remedy instead.
import { useEffect, useState, type ReactNode } from 'react';
import { RefreshCw } from 'lucide-react';
import { t } from '../i18n';
import { ago } from './time';
import type { ActionState } from './useAsyncAction';

export function RefreshButton({
  state,
  onRefresh,
  updatedAt,
  note,
  disabled,
  label,
}: {
  state: ActionState;
  onRefresh(): void;
  /** When what is shown was last read (ms), if known beyond this button. */
  updatedAt?: number;
  /** What the last refresh found that refreshing cannot change. */
  note?: ReactNode;
  disabled?: boolean;
  label?: string;
}) {
  // The "updated" line follows the clock.
  const [, tick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(id);
  }, []);
  const when = state.doneAt ?? updatedAt;
  const text = label ?? t('ui.refresh');
  return (
    <span className="ui-refresh">
      <button
        type="button"
        className="icon sm"
        title={text}
        aria-label={text}
        aria-busy={state.busy}
        disabled={disabled || state.busy}
        onClick={onRefresh}
      >
        <RefreshCw className={state.busy ? 'spin' : undefined} />
      </button>
      <span className={`ui-refresh-status small ${state.error ? 'error' : 'muted'}`} role="status">
        {state.busy
          ? t('ui.refreshing')
          : state.error
            ? state.error
            : note
              ? note
              : when !== undefined
                ? t('ui.updatedAgo', { when: ago(when) })
                : ''}
      </span>
    </span>
  );
}
