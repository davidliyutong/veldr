// Collapsible Web Apps launcher rendered at the bottom of Sidebar.tsx via
// `PluginDef.sidebar`. Shown ONLY in desktop mode (`hostCaps().webApps`).
//
// - Clicking an App opens it with its default profile (or focuses an existing
//   tab matching the same App + same profile).
// - Context menu offers Open, "Open with profile…", Open in the system
//   browser, Copy Address, Edit (Settings at that app) and Remove (at once,
//   with Undo: only the launcher goes).

import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Copy, ExternalLink, Pencil, Settings, Trash2 } from 'lucide-react';
import { storage } from '../../brand';
import { openMenu, type MenuEntry } from '../../contextMenu';
import { hostCaps } from '../../host';
import { errorText } from '../../lib/api';
import { t } from '../../i18n';
import { useStore } from '../../state/store';
import { copyWithFeedback } from '../../ui/toast';
import { loadWebApps, openWebApp, removeWebApp, resolveProfile, useWebApps, webAppRow, WEBAPPS_PAGE, type WebApp } from './webApps';
import { AppIcon } from './appIcons';
import './browser.css';

const COLLAPSED_KEY = 'webAppsSidebarCollapsed';

function readCollapsed(): boolean {
  try {
    return storage.get(COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
}

export function WebAppsSidebar() {
  const available = hostCaps().webApps;
  const apps = useWebApps((s) => s.apps);
  const profiles = useWebApps((s) => s.profiles);
  const loaded = useWebApps((s) => s.loaded);
  const [collapsed, setCollapsed] = useState(readCollapsed);

  useEffect(() => {
    if (available && !loaded) void loadWebApps();
  }, [available, loaded]);

  if (!available) return null;

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        storage.set(COLLAPSED_KEY, next ? '1' : '0');
      } catch {
        /* ignore storage failure */
      }
      return next;
    });
  };

  const openManage = () => useStore.getState().openSettings({ page: WEBAPPS_PAGE });

  const removeApp = async (app: WebApp) => {
    try {
      await removeWebApp(app);
    } catch (e) {
      useStore.getState().toast(t('browser.webApps.saveFailed', { error: errorText(e) }), undefined, undefined, 'error');
    }
  };

  const openAppContextMenu = (ev: React.MouseEvent, app: WebApp) => {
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
    openMenu(ev, [
      { label: t('browser.webApps.openApp'), run: () => void openWebApp(app) },
      { label: t('browser.webApps.openWithProfile'), submenu: profileItems },
      { label: t('browser.openOutside'), icon: <ExternalLink />, run: () => void window.open(app.url, '_blank', 'noopener,noreferrer') },
      { label: t('browser.copyAddress'), icon: <Copy />, run: () => void copyWithFeedback(app.url) },
      'sep',
      {
        label: t('browser.webApps.edit'),
        icon: <Pencil />,
        run: () => useStore.getState().openSettings({ page: WEBAPPS_PAGE, row: webAppRow('app', app.id) }),
      },
      { label: t('browser.webApps.remove'), icon: <Trash2 />, danger: true, run: () => void removeApp(app) },
    ]);
  };

  return (
    <section className="webapps-sidebar" data-testid="webapps-sidebar" aria-label={t('browser.webApps.title')}>
      <div className="webapps-sidebar-head">
        <button
          type="button"
          className="webapps-sidebar-toggle"
          aria-expanded={!collapsed}
          data-testid="webapps-sidebar-toggle"
          onClick={toggleCollapsed}
        >
          <span className="caret">{collapsed ? <ChevronRight /> : <ChevronDown />}</span>
          <span className="section-title">{t('browser.webApps.title')}</span>
        </button>
        <button
          type="button"
          className="icon sm"
          title={t('browser.webApps.manage')}
          aria-label={t('browser.webApps.manage')}
          onClick={openManage}
        >
          <Settings />
        </button>
      </div>
      {!collapsed && (
        <div className="webapps-sidebar-list">
          {apps.length === 0 ? (
            <button type="button" className="webapps-empty muted" onClick={openManage}>
              {t('browser.webApps.empty')}
            </button>
          ) : (
            apps.map((app) => {
              const profile = resolveProfile(app.profile, profiles);
              return (
                <button
                  key={app.id}
                  type="button"
                  className="webapps-item"
                  data-testid={`webapp-launch-${app.id}`}
                  title={profile ? `${app.name} (${profile.name})` : app.name}
                  onClick={() => void openWebApp(app)}
                  onContextMenu={(e) => openAppContextMenu(e, app)}
                >
                  <span className="webapps-item-mark">
                    <AppIcon app={app} className="webapps-item-icon" />
                    {profile && (
                      <span className="browser-profile-dot webapps-item-profile" style={{ backgroundColor: profile.color }} aria-hidden />
                    )}
                  </span>
                  <span className="ellipsis">{app.name}</span>
                </button>
              );
            })
          )}
        </div>
      )}
    </section>
  );
}
