// The menu of a web app's row, the same in the sidebar's list and on the
// settings page: open it (with a profile of the user's choosing), outside
// the app, copy its address, edit it, remove it (with Undo).

import { Copy, ExternalLink, Pencil, Trash2 } from 'lucide-react';
import type { MenuEntry } from '../../contextMenu';
import { t } from '../../i18n';
import { errorText } from '../../lib/api';
import { useStore } from '../../state/store';
import { copyWithFeedback } from '../../ui/toast';
import { openWebApp, removeWebApp, type WebApp, type WebProfile } from './webApps';

/** Removes an app (webApps.ts, with Undo), saying why it could not. */
export async function removeApp(app: WebApp) {
  try {
    await removeWebApp(app);
  } catch (e) {
    useStore.getState().toast(t('browser.webApps.saveFailed', { error: errorText(e) }), undefined, undefined, 'error');
  }
}

/** The entries of app's menu; edit opens it for editing where the list is.
 * A viewer's menu changes nothing. */
export function appMenuEntries(app: WebApp, profiles: readonly WebProfile[], o: { edit(): void; viewOnly?: boolean }): MenuEntry[] {
  const profileItems: MenuEntry[] = [
    {
      label: t('browser.profile.default'),
      icon: <span className="browser-profile-dot is-default" aria-hidden />,
      run: () => void openWebApp(app, null),
    },
    ...profiles.map((p) => ({
      label: p.name,
      icon: <span className="browser-profile-dot" style={{ backgroundColor: p.color }} aria-hidden />,
      run: () => void openWebApp(app, p.id),
    })),
  ];
  const out: MenuEntry[] = [
    { label: t('browser.webApps.openApp'), run: () => void openWebApp(app) },
    { label: t('browser.webApps.openWithProfile'), submenu: profileItems },
    { label: t('browser.openOutside'), icon: <ExternalLink />, run: () => void window.open(app.url, '_blank', 'noopener,noreferrer') },
    { label: t('browser.copyAddress'), icon: <Copy />, run: () => void copyWithFeedback(app.url) },
  ];
  if (o.viewOnly) return out;
  return [
    ...out,
    'sep',
    { label: t('browser.webApps.edit'), icon: <Pencil />, run: o.edit },
    { label: t('browser.webApps.remove'), icon: <Trash2 />, danger: true, run: () => void removeApp(app) },
  ];
}
