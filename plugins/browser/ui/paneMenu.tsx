import { commandWindow } from '@workspace/ui/window';
// The browser pane's own items at the head of its header's "⋯" and its
// tab's menu (PaneViewDef.menu): reload, the address (copy it, open it in
// the system's browser), Developer Tools, the profile's site data, and for
// a Web App its settings. The header's "⋯" is the pane's one menu of the
// page (BrowserPane.tsx draws no "more" of its own). The page's own
// right-click menu is the desktop shell's (desktop/src/contextMenu.ts).
import { Copy, ExternalLink, Pencil, RotateCw, Terminal, Trash2, UsersRound } from 'lucide-react';
import type { MenuEntry } from '@workspace/ui/contextMenu';
import { host, hostCaps } from '@host/desktop';
import { t } from '@host/i18n';
import { useStore } from '@host/windowState';
import type { PluginView } from '@host/layout';
import { copyWithFeedback } from '@workspace/ui/toast';
import { frameKey, openDevTools, reloadPage, useFrames } from './frames';
import { confirmAndClearProfileData, effectiveProfileId, isAppView, resolveApp, resolveProfile, webAppRow, WEBAPPS_PAGE } from './webApps';

export function browserPaneMenu(m: string, view: PluginView): MenuEntry[] {
  const k = frameKey(m, view.id);
  const { pages, nav } = useFrames.getState();
  const page = pages[k];
  const app = isAppView(view) && typeof view.app === 'string' ? resolveApp(view.app) : undefined;
  // The address as the user means it (http://localhost:3000/docs), and the
  // one loaded (through a forward), which the system's browser can reach.
  const shown = nav[k]?.url || page?.url || (typeof view.url === 'string' ? view.url : '') || app?.url || '';
  const loaded = page?.src ?? '';

  const profiles = hostCaps().webApps;
  const profileId = effectiveProfileId(view);
  const profileName = resolveProfile(profileId)?.name ?? t('browser.profile.default');
  return [
    ...(page ? [{ label: t('browser.reload'), icon: <RotateCw />, run: () => reloadPage(k) }] : []),
    ...(shown ? [{ label: t('browser.copyAddress'), icon: <Copy />, run: () => void copyWithFeedback(shown) }] : []),
    ...(loaded
      ? [
          {
            label: t('browser.openOutside'),
            icon: <ExternalLink />,
            run: () => void commandWindow().open(loaded, '_blank', 'noopener,noreferrer'),
          },
        ]
      : []),
    ...(page ? [{ label: t('browser.devtools'), icon: <Terminal />, run: () => void openDevTools(k) }] : []),
    ...(profiles && page && host().profiles.canClearData
      ? [
          {
            label: t('browser.webApps.clearData'),
            icon: <Trash2 />,
            run: () =>
              void confirmAndClearProfileData(profileId ?? '', profileName).then((cleared) => {
                if (cleared) reloadPage(k);
              }),
          },
        ]
      : []),
    ...(profiles || app ? ['sep' as const] : []),
    ...(profiles
      ? [
          {
            label: t('browser.manageProfiles'),
            icon: <UsersRound />,
            run: () => useStore.getState().openSettings({ page: WEBAPPS_PAGE }),
          },
        ]
      : []),
    ...(app
      ? [
          {
            label: t('browser.webApps.editApp'),
            icon: <Pencil />,
            run: () => useStore.getState().openSettings({ page: WEBAPPS_PAGE, row: webAppRow('app', app.id) }),
          },
        ]
      : []),
  ];
}
