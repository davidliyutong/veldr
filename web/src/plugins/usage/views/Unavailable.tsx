// An account whose source is not there on some machines (Antigravity's app
// or IDE not open): a fact the user expected, not a problem. Its last
// numbers stay, it updates by itself once the source is back, and Refresh
// cannot bring it sooner; where agy could read it, the user may ask for that
// once, after being told what agy does to its sign-in, and keep doing so.
import { Info } from 'lucide-react';
import { confirmCheckDialog } from '../../../dialog';
import { t } from '../../../i18n';
import { setSetting, useSettings } from '../../../settings';
import { useStore } from '../../../state/store';
import { since } from '../../../ui';
import { providerName, type UsageAccount } from '../model';
import { agyReadNow } from '../state';

/** The setting that keeps reading Antigravity with agy. */
const AGY_SETTING = 'usage.antigravityCli';

export function Unavailable({
  account,
  issues,
  labelOf,
}: {
  account: UsageAccount;
  issues: NonNullable<UsageAccount['issues']>;
  labelOf(m: string): string;
}) {
  const viewOnly = useSettings((s) => s.viewOnly);
  const always = useSettings((s) => s.values[AGY_SETTING]?.value === true);
  const machines = issues.map((i) => i.machine);
  const withAgy = account.provider === 'antigravity' ? issues.find((i) => i.cli)?.machine : undefined;
  const readOnce = async (m: string) => {
    const answer = await confirmCheckDialog({
      title: t('usage.agy.title'),
      message: t('usage.agy.message'),
      confirm: t('usage.agy.confirm'),
      check: t('usage.agy.always'),
      checked: always,
    });
    if (!answer) return;
    const store = useStore.getState();
    if (answer.checked !== always) {
      const err = await setSetting(AGY_SETTING, answer.checked);
      if (err) store.toast(err, undefined, undefined, 'error');
    }
    const err = await agyReadNow(m);
    if (err) store.toast(t('usage.agy.failed', { machine: labelOf(m), error: err }), undefined, undefined, 'error');
    else store.toast(t('usage.agy.started', { machine: labelOf(m) }));
  };
  return (
    <div className="usage-unavailable" role="note" data-unavailable={machines.join(' ')}>
      <Info />
      <div>
        <div>
          {t('usage.notOpen', { provider: providerName(account.provider), machines: machines.map(labelOf).join(', ') })}
          {account.asOf ? ` ${t('usage.notOpen.asOf', { when: since(account.asOf * 1000) })}` : ''}
        </div>
        {account.provider === 'antigravity' && !viewOnly && (
          <div className="usage-unavailable-actions">
            {withAgy ? (
              <button type="button" className="sm" onClick={() => void readOnce(withAgy)}>
                {t('usage.agy.readOnce')}
              </button>
            ) : (
              <button type="button" className="link" onClick={() => useStore.getState().openSettings({ page: 'usage', row: AGY_SETTING })}>
                {t('usage.agy.about')}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
