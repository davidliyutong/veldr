// Confirmations the user may stop asking (docs/features/52-ui-components.md#guards):
// the dialog's "Don't ask again" turns off the setting that asks, and the
// toast that says so opens the setting's row, so the way back is one click
// away. Only for what Undo takes back or what is harmless to repeat; what
// cannot be undone, is a matter of security, or ends an agent's work
// always asks.

import { confirmCheckDialog } from '@workspace/ui/dialogState';
import { t, type MessageKey } from '../i18n';
import { setSetting } from '../core/settings';
import { useStore } from '../state/store';

/** Asks; true to go on. Ticked, the boolean setting (true: ask) is turned
 * off, and the toast opens its row on its settings page. */
export async function confirmOrStopAsking(o: {
  setting: string;
  /** The settings page with the setting's row (its section). */
  page: string;
  title: string;
  message: string;
  confirm: string;
  danger?: boolean;
}): Promise<boolean> {
  const answer = await confirmCheckDialog({
    title: o.title,
    message: o.message,
    confirm: o.confirm,
    danger: o.danger,
    check: t('dialog.dontAsk'),
    checked: false,
  });
  if (!answer) return false;
  if (answer.checked) {
    void setSetting(o.setting, false);
    useStore.getState().toast(t('dialog.dontAskDone', { setting: t(`settings.${o.setting}` as MessageKey) }), {
      label: t('dialog.openSetting'),
      run: () => useStore.getState().openSettings({ page: o.page, row: o.setting }),
    });
  }
  return true;
}
