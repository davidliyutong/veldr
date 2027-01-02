import { commandWindow } from '@workspace/ui/window';
// The browser pane's own items at the head of its header's "⋯" and its
// tab's menu (PaneViewDef.menu): reload, the address (copy it, open it in
// the system's browser), Developer Tools, the profile's site data, and for
// a Web App its settings. On a page of another host: reaching it through the
// pane's machine (proxyRules.ts). The header's "⋯" is the pane's one menu of the
// page (BrowserPane.tsx draws no "more" of its own). The page's own
// right-click menu is the desktop shell's (desktop/src/contextMenu.ts).
import { Copy, ExternalLink, Pencil, RotateCw, Terminal, Trash2, UsersRound, Waypoints } from 'lucide-react';
import type { MenuEntry } from '@workspace/ui/contextMenu';
import { host, hostCaps } from '@host/desktop';
import { t } from '@host/i18n';
import type { PluginView } from '@host/layout';
import { copyWithFeedback } from '@workspace/ui/toast';
import { useStore } from '@host/windowState';
import { frameKey, openDevTools, reloadPage, useFrames } from './frames';
import { canProxy, proxyHost, proxyNode, proxyRuleOf, removeProxyRule, sayFailed, setProxyRule, useProxyRules } from './proxyRules';
import { FORWARDS_PANEL } from './view';
import { WebAppsService } from '@host/contracts';
import { serviceRegistry } from '@host/services';

/** Reaching the page's host through the pane's machine, or no longer. A rule
 * wider than the host is changed in the panel: it is not this page's alone. */
function proxyItems(m: string, url: string): MenuEntry[] {
  const { ok, hubId, rules } = useProxyRules.getState();
  const name = proxyHost(url);
  if (!ok || !name) return [];
  const rule = proxyRuleOf(rules, url);
  const change = (work: Promise<void>) => void work.catch(sayFailed);
  const icon = <Waypoints />;
  if (rule && rule.pattern !== name)
    return [
      {
        label: t('browser.proxy.manage', { host: name, machine: proxyNode(rule).label }),
        icon,
        run: () => useStore.getState().setPanel(FORWARDS_PANEL),
      },
    ];
  if (rule && (!canProxy(m) || (rule.machine === m && rule.hubId === hubId)))
    return [
      { label: t('browser.proxy.stop', { host: name, machine: proxyNode(rule).label }), icon, run: () => change(removeProxyRule(name)) },
    ];
  if (!canProxy(m)) return [];
  const machine = useStore.getState().machines[m]?.label ?? m;
  return [
    {
      label: t('browser.proxy.use', { host: name, machine }),
      icon,
      run: () => change(setProxyRule({ pattern: name, machine: m, enabled: true })),
    },
  ];
}

export function browserPaneMenu(m: string, view: PluginView): MenuEntry[] {
  const k = frameKey(m, view.id);
  const { pages, nav } = useFrames.getState();
  const page = pages[k];
  const catalog = serviceRegistry.get(WebAppsService);
  const app = typeof view.app === 'string' ? catalog?.app(view.app) : undefined;
  // The address as the user means it (http://localhost:3000/docs), and the
  // one loaded (through a forward), which the system's browser can reach.
  const shown = nav[k]?.url || page?.url || (typeof view.url === 'string' ? view.url : '') || app?.url || '';
  const loaded = page?.src ?? '';

  const profiles = hostCaps().webApps && catalog;
  const profileId = catalog?.profileId(view);
  const profileName = catalog?.profile(profileId)?.name ?? t('identity.defaultProfile');
  return [
    ...(page ? [{ label: t('browser.reload'), icon: <RotateCw />, run: () => reloadPage(k) }] : []),
    ...(shown ? [{ label: t('action.copyAddress'), icon: <Copy />, run: () => void copyWithFeedback(shown) }] : []),
    ...(loaded
      ? [
          {
            label: t('action.openOutside'),
            icon: <ExternalLink />,
            run: () => void commandWindow().open(loaded, '_blank', 'noopener,noreferrer'),
          },
        ]
      : []),
    ...proxyItems(m, shown),
    ...(page ? [{ label: t('browser.devtools'), icon: <Terminal />, run: () => void openDevTools(k) }] : []),
    ...(profiles && page && host().profiles.canClearData
      ? [
          {
            label: t('identity.clearSiteData'),
            icon: <Trash2 />,
            run: () =>
              void profiles.clear(profileId ?? '', profileName).then((cleared) => {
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
            run: () => profiles.manage(),
          },
        ]
      : []),
    ...(app
      ? [
          {
            label: t('browser.editApp'),
            icon: <Pencil />,
            run: () => catalog?.manage(app.id),
          },
        ]
      : []),
  ];
}
