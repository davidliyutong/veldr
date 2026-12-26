// An account whose source is not there on some machines (Antigravity's app
// or IDE not open): a fact the user expected, not a problem. Its last
// numbers stay, it updates by itself once the source is back, and Refresh
// cannot bring it sooner; where agy could read it, the user may ask for that
// once, after being told what agy does to its sign-in, and keep doing so.
import { useRef } from 'react';
import { captureWrite, writeClaims } from '@host/writeContext';
import { Info } from 'lucide-react';
import { confirmCheckDialog } from '@workspace/ui/dialogState';
import { t } from '@host/i18n';
import { setSetting, useSettings } from '@host/settings';
import { useStore } from '@host/windowState';
import { since, usePanelShown, useWhenShown } from '@workspace/ui';
import { providerName, type UsageAccount } from '../model';
import { agyReadNow, usageActive, useUsage } from '../state';

/** The setting that keeps reading Antigravity with agy. */
const AGY_SETTING = 'usage.antigravityCli';
const claimRead = writeClaims<string>();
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
  const button = useRef<HTMLButtonElement>(null);
  const readOnce = async (m: string) => {
    const anchor = button.current;
    const permitted = captureWrite(m);
    if (!anchor) return;
    const claim = claimRead(m, permitted);
    if (!claim) return;
    const current = () => {
      const snapshot = useUsage.getState().snapshot;
      return (
        claim.current() &&
        button.current === anchor &&
        usageActive() &&
        snapshot &&
        !snapshot.offline &&
        snapshot.accounts.some(
          (a) => a.provider === 'antigravity' && a.issues?.some((i) => i.machine === m && i.code === 'not_running' && i.cli),
        )
      );
    };
    try {
      if (!current()) return;
      const answer = await confirmCheckDialog({
        title: t('usage.agy.title'),
        message: t('usage.agy.message'),
        confirm: t('usage.agy.confirm'),
        check: t('usage.agy.always'),
        checked: always,
      });
      if (!answer || !current()) return;
      const store = useStore.getState();
      if (answer.checked !== always) {
        if ((useSettings.getState().values[AGY_SETTING]?.value === true) !== always) {
          store.toast(t('settings.editConflict'));
          return;
        }
        const err = await setSetting(AGY_SETTING, answer.checked);
        if (!current()) return;
        if (err) store.toast(err, undefined, undefined, 'error');
      }
      const err = await agyReadNow(m);
      if (!claim.current()) return;
      if (err) store.toast(t('usage.agy.failed', { machine: labelOf(m), error: err }), undefined, undefined, 'error');
      else store.toast(t('usage.agy.started', { machine: labelOf(m) }));
    } finally {
      claim.release();
    }
  };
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
              <button
                key={JSON.stringify([account.key, withAgy])}
                ref={button}
                type="button"
                className="sm"
                onClick={() => void readOnce(withAgy)}
              >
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
