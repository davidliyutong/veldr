// An account whose source is not there on some machines (Antigravity's app
// or IDE not open): a fact the user expected, not a problem. Its last
// numbers stay, it updates by itself once the source is back, and Refresh
// cannot bring it sooner; where agy could read it, the user may ask for that
// once, after being told what agy does to its sign-in, and keep doing so.
import { Info } from 'lucide-react';
import { confirmCheckDialog } from '@workspace/ui/dialogState';
import { t } from '@host/i18n';
import { setSetting, useSettings } from '@host/settings';
import { useStore } from '@host/windowState';
import { confirmWork, useWork } from '@host/workOwner';
import { disabledTriggerProps, since, Tooltip, usePanelShown, useWhenShown } from '@workspace/ui';
import { providerName, type UsageAccount } from '../model';
import { agyReadNow, usageActive, useUsage } from '../state';
import { agyReadWorkKey, usageVisibility, usageWork } from '../work';

/** The setting that keeps reading Antigravity with agy. */
const AGY_SETTING = 'usage.antigravityCli';
const usageStore = useUsage;
const settingsStore = useSettings;

export function Unavailable({
  account,
  issues,
  labelOf,
}: {
  account: UsageAccount;
  issues: NonNullable<UsageAccount['issues']>;
  labelOf(m: string): string;
}) {
  const shown = usePanelShown();
  const offline = useWhenShown(usageStore, (s) => s.snapshot?.offline, shown);
  const always = useWhenShown(settingsStore, (s) => s.values[AGY_SETTING]?.value === true, shown);
  const machines = issues.map((i) => i.machine);
  const withAgy = account.provider === 'antigravity' ? issues.find((i) => i.cli)?.machine : undefined;
  const work = useWork(usageWork, withAgy ? agyReadWorkKey(withAgy) : undefined, { visibility: usageVisibility, shown });
  const busy = work?.kind === 'running';
  const readOnce = (m: string) => {
    const initialAlways = always;
    const machineLabel = labelOf(m);
    const eligible = () => {
      const snapshot = useUsage.getState().snapshot;
      return (
        usageActive() &&
        !!snapshot &&
        !snapshot.offline &&
        snapshot.accounts.some(
          (a) => a.provider === 'antigravity' && a.issues?.some((i) => i.machine === m && i.code === 'not_running' && i.cli),
        )
      );
    };
    let checked = initialAlways;
    return confirmWork(
      usageWork,
      agyReadWorkKey(m),
      async (signal) => {
        if (!eligible()) return false;
        const answer = await confirmCheckDialog({
          title: t('usage.agy.title'),
          message: t('usage.agy.message'),
          confirm: t('usage.agy.confirm'),
          check: t('usage.agy.always'),
          checked: initialAlways,
        });
        if (!answer || signal.aborted || !eligible()) return false;
        checked = answer.checked;
        return true;
      },
      async ({ permitted }) => {
        if (!permitted() || !eligible()) return undefined;
        const store = useStore.getState();
        if (checked !== initialAlways) {
          if ((useSettings.getState().values[AGY_SETTING]?.value === true) !== initialAlways) {
            store.toast(t('settings.editConflict'));
            return undefined;
          }
          const err = await setSetting(AGY_SETTING, checked);
          if (!permitted() || !eligible()) return undefined;
          if (err) store.toast(err, undefined, undefined, 'error');
        }
        const err = await agyReadNow(m);
        if (!permitted()) return undefined;
        if (err) store.toast(t('usage.agy.failed', { machine: machineLabel, error: err }), undefined, undefined, 'error');
        else store.toast(t('usage.agy.started', { machine: machineLabel }));
        return { kind: 'agy-read' as const };
      },
      { retain: 'none' },
    );
  };
  const busyReason = busy ? ('running' as const) : undefined;
  return (
    <div className="usage-unavailable" role="note" data-unavailable={machines.join(' ')}>
      <Info />
      <div>
        <div>
          {t('usage.notOpen', { provider: providerName(account.provider), machines: machines.map(labelOf).join(', ') })}
          {account.asOf ? ` ${t('usage.notOpen.asOf', { when: since(account.asOf * 1000) })}` : ''}
        </div>
        {account.provider === 'antigravity' && !offline && (
          <div className="usage-unavailable-actions">
            {withAgy ? (
              <Tooltip disabledReason={busyReason}>
                <button
                  key={JSON.stringify([account.key, withAgy])}
                  type="button"
                  className="sm"
                  {...disabledTriggerProps(busyReason)}
                  onClick={() => void readOnce(withAgy)}
                >
                  {t('usage.agy.readOnce')}
                </button>
              </Tooltip>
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
