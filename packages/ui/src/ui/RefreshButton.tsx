// Refresh, saying how it went: it turns while it runs, then tells when
// the content was updated or why it could not be, beside the button. When
// refreshing cannot change what is shown (its source is not there), say
// so with note and offer the real remedy instead.
import type { ReactNode } from 'react';
import { RefreshCw } from 'lucide-react';
import { t } from '../i18n/kit';
import { useMinuteClock } from '../lib/scheduler';
import type { DisabledReason } from './disabled';
import { IconButton } from './IconButton';
import { ago } from './time';
import type { ActionState } from './useAsyncAction';

export function RefreshButton({
  state,
  onRefresh,
  updatedAt,
  note,
  disabledReason,
  label,
}: {
  state: ActionState;
  onRefresh(): void;
  /** When what is shown was last read (ms), if known beyond this button. */
  updatedAt?: number;
  /** What the last refresh found that refreshing cannot change. */
  note?: ReactNode;
  /** Why it cannot refresh now (it cannot while a refresh runs). */
  disabledReason?: DisabledReason;
  label?: string;
}) {
  const when = state.doneAt ?? updatedAt;
  // The "updated" line follows the shared clock only while shown and visible.
  const now = useMinuteClock(when !== undefined, 30_000);
  const text = label ?? t('ui.refresh');
  return (
    <span className="ui-refresh">
      <IconButton
        icon={<RefreshCw className={state.busy ? 'spin' : undefined} aria-hidden />}
        label={text}
        busy={state.busy}
        disabledReason={disabledReason ?? (state.busy ? 'running' : undefined)}
        onPress={() => onRefresh()}
      />
      <span className={`ui-refresh-status small ${state.error ? 'error' : 'muted'}`} role="status">
        {state.busy
          ? t('ui.refreshing')
          : state.error
            ? state.error
            : note
              ? note
              : when !== undefined
                ? t('ui.updatedAgo', { when: ago(when, now) })
                : ''}
      </span>
    </span>
  );
}
