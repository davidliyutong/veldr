// The Web Apps section at the bottom of Sidebar.tsx (`PluginDef.sidebar`),
// in the desktop app only (`hostCaps().webApps`); docs/features/45.
//
// - Its title row is a panel header's: the title (which folds the list),
//   then "+" (a Web App's name and address, in place), Select and "⋯";
//   its empty space's menu offers the same.
// - The list is the kit's List: a click opens an App with its default
//   profile (or focuses a tab open on the same App and profile); ⌘/Ctrl- and
//   Shift-click (or the selection mode) select without opening, removed
//   together with one Undo; F2 or a double click on the name renames in
//   place; a row's menu offers Open, "Open with profile…", the system's
//   browser, Copy Address, Edit (Settings at that app) and Remove (at once,
//   with Undo: only the launcher goes).
// - A row says where the App is (host and port) and, with a dot, whether a
//   tab shows it now.

import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Ellipsis, Plus, Settings, Trash2 } from 'lucide-react';
import {
  EmptyState,
  IconButton,
  InlineFormPopover,
  InlineRename,
  List,
  openMenu,
  openMenuAt,
  renameClick,
  SelectToggle,
  StatusDot,
  Tooltip,
  useContextMenuTrigger,
  useSelectionMode,
  type MenuEntry,
} from '../../ui';
import { storage } from '../../brand';
import { hostCaps } from '../../host';
import { t } from '../../i18n';
import { useStore } from '../../state/store';
import { useTerms } from '../../state/terms';
import * as L from '../../workbench/layout';
import {
  loadWebApps,
  makeWebAppId,
  MAX_WEB_APPS,
  openWebApp,
  removeWebApps,
  renameWebApp,
  resolveProfile,
  saveWebApps,
  useWebApps,
  validateWebAppName,
  validateWebAppUrl,
  webAppRow,
  WEBAPPS_PAGE,
  WEBAPPS_VERSION,
  withAppSaved,
  type WebApp,
} from './webApps';
import { errorText } from '../../lib/api';
import { AppIcon } from './appIcons';
import { appMenuEntries } from './appMenu';
import { BROWSER_PLUGIN, BROWSER_VIEW } from './view';
import './browser.css';

const COLLAPSED_KEY = 'webAppsSidebarCollapsed';

function readCollapsed(): boolean {
  try {
    return storage.get(COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
}

/** Where an App is, as its row says it: its host and port ("localhost:3000",
 * "grafana.lab"); its address as given when it cannot be read. */
export function appPlace(url: string): string {
  try {
    const u = new URL(url);
    return u.host || url;
  } catch {
    return url;
  }
}

/** The Apps a tab shows now, on any machine (a row's dot). */
const openApps = (machines: ReturnType<typeof useTerms.getState>['machines']): string =>
  [
    ...new Set(
      Object.values(machines).flatMap((st) =>
        (st?.layout?.workspaces ?? []).flatMap((ws) =>
          L.pluginViews(ws, BROWSER_PLUGIN, BROWSER_VIEW).flatMap((e) => (typeof e.view.app === 'string' ? [e.view.app] : [])),
        ),
      ),
    ),
  ]
    .sort()
    .join('\n');

const failed = (e: unknown) =>
  useStore.getState().toast(t('browser.webApps.saveFailed', { error: errorText(e) }), undefined, undefined, 'error');

export function WebAppsSidebar() {
  const available = hostCaps().webApps;
  const apps = useWebApps((s) => s.apps);
  const profiles = useWebApps((s) => s.profiles);
  const loaded = useWebApps((s) => s.loaded);
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const viewOnly = useStore((s) => s.viewOnly);
  const [renaming, setRenaming] = useState<string>();
  const [adding, setAdding] = useState(false);
  const open = new Set(useTerms((s) => openApps(s.machines)).split('\n'));
  const mode = useSelectionMode();
  const plus = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  // How the rename field closed: Enter and Escape give the row the keyboard back.
  const closedBy = useRef<'key' | 'blur'>('blur');
  const removeMany = (picked: readonly WebApp[]) => void removeWebApps(picked).catch(failed);
  const head = useContextMenuTrigger<HTMLDivElement>((at) => openMenu(at, sectionMenu()));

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
  const full = apps.length >= MAX_WEB_APPS;
  const startAdd = () => {
    if (collapsed) toggleCollapsed();
    setAdding(true);
  };

  /** The section's menu (its title's, its empty space's, its "⋯"). */
  function sectionMenu(): MenuEntry[] {
    return [
      ...(viewOnly
        ? []
        : [
            {
              label: t('browser.webApps.addApp'),
              icon: <Plus />,
              ...(full ? { disabled: true, disabledReason: { text: t('browser.webApps.limitReached', { max: MAX_WEB_APPS }) } } : {}),
              run: startAdd,
            },
          ]),
      { label: t('browser.webApps.manage'), icon: <Settings />, run: openManage },
    ];
  }

  /** Adds an App from its name and address (its profile, icon and the
   * rest are Settings'). */
  const addApp = async (v: Record<string, string>) => {
    const now = useWebApps.getState();
    const name = validateWebAppName(v.name ?? '')!;
    const url = validateWebAppUrl(v.url ?? '')!;
    const id = makeWebAppId(
      'app',
      name,
      now.apps.map((a) => a.id),
    );
    await saveWebApps({ version: WEBAPPS_VERSION, apps: withAppSaved(now.apps, { id, name, url }), profiles: now.profiles });
    setAdding(false);
  };

  return (
    <section className="webapps-sidebar" data-testid="webapps-sidebar" aria-label={t('browser.webApps.title')}>
      <div className="webapps-sidebar-head" {...head}>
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
        {!viewOnly && (
          <div ref={plus} className="webapps-sidebar-new">
            <IconButton
              icon={Plus}
              label={t('browser.webApps.addApp')}
              disabledReason={full ? { text: t('browser.webApps.limitReached', { max: MAX_WEB_APPS }) } : undefined}
              hasPopup="dialog"
              expanded={adding}
              data-testid="webapps-sidebar-add"
              onPress={() => (adding ? setAdding(false) : startAdd())}
            />
          </div>
        )}
        {!viewOnly && !collapsed && apps.length > 1 && <SelectToggle mode={mode} />}
        <IconButton icon={Ellipsis} label={t('ui.more')} hasPopup="menu" onPress={(e) => openMenuAt(e.currentTarget, sectionMenu())} />
      </div>
      <InlineFormPopover
        open={adding}
        anchor={plus}
        placement="end top"
        label={t('browser.webApps.addApp')}
        submitLabel={t('browser.webApps.addApp')}
        fields={[
          {
            name: 'name',
            label: t('browser.webApps.appName'),
            placeholder: t('browser.webApps.appNamePlaceholder'),
            required: true,
            validate: (v) => (validateWebAppName(v) ? undefined : t('browser.webApps.invalidName')),
          },
          {
            name: 'url',
            label: t('browser.webApps.appUrl'),
            placeholder: t('browser.webApps.appUrlPlaceholder'),
            required: true,
            validate: (v) => (validateWebAppUrl(v) ? undefined : t('browser.webApps.invalidUrl')),
          },
        ]}
        errorText={(e) => t('browser.webApps.saveFailed', { error: errorText(e) })}
        onSubmit={addApp}
        onCancel={() => setAdding(false)}
      />
      {!collapsed && (
        <div ref={list} className="webapps-sidebar-list">
          <List<WebApp>
            label={t('browser.webApps.title')}
            items={apps}
            getKey={(a) => a.id}
            textValue={(a) => a.name}
            refOf={(a) => ({ kind: 'webApp', m: '', id: a.id })}
            multiple={!viewOnly}
            selectionMode={viewOnly ? undefined : mode}
            onAction={(_, app) => void openWebApp(app)}
            onRename={viewOnly ? undefined : (id) => setRenaming(id)}
            onDelete={viewOnly ? undefined : (targets) => removeMany(targets.items)}
            rowMenu={(targets) =>
              targets.items.length > 1
                ? viewOnly
                  ? []
                  : [
                      {
                        label: t('browser.webApps.removeN', { n: targets.items.length }),
                        icon: <Trash2 />,
                        danger: true,
                        run: () => removeMany(targets.items),
                      },
                    ]
                : appMenuEntries(targets.items[0], profiles, {
                    viewOnly,
                    edit: () => useStore.getState().openSettings({ page: WEBAPPS_PAGE, row: webAppRow('app', targets.items[0].id) }),
                  })
            }
            blankMenu={sectionMenu}
            batchActions={(targets) => (
              <button type="button" className="sm danger" onClick={() => removeMany(targets.items)}>
                <Trash2 aria-hidden />
                <span>{t('browser.webApps.removeN', { n: targets.items.length })}</span>
              </button>
            )}
            empty={
              <EmptyState
                action={
                  viewOnly
                    ? { label: t('browser.webApps.manage'), onPress: openManage }
                    : { label: t('browser.webApps.addApp'), onPress: startAdd }
                }
              >
                {t('browser.webApps.empty')}
              </EmptyState>
            }
            renderRow={(app) => {
              const profile = resolveProfile(app.profile, profiles);
              if (renaming === app.id)
                return (
                  <InlineRename
                    value={app.name}
                    className="webapps-item-rename"
                    label={t('browser.webApps.appName')}
                    empty="cancel"
                    unchanged="cancel"
                    validate={(v) => (validateWebAppName(v) ? undefined : t('browser.webApps.invalidName'))}
                    commit={(v) => renameWebApp(app, validateWebAppName(v)!).catch((e: unknown) => Promise.reject(new Error(errorText(e))))}
                    onClose={(by) => (closedBy.current = by)}
                    onDone={() => {
                      setRenaming(undefined);
                      if (closedBy.current === 'key')
                        requestAnimationFrame(() =>
                          list.current?.querySelector<HTMLElement>(`[data-sel-id="${CSS.escape(app.id)}"]`)?.focus(),
                        );
                    }}
                  />
                );
              const place = appPlace(app.url);
              const shown = open.has(app.id);
              return (
                <Tooltip content={profile ? `${app.name} (${profile.name}) · ${app.url}` : `${app.name} · ${app.url}`} placement="right">
                  <span
                    className="webapps-item"
                    data-testid={`webapp-launch-${app.id}`}
                    onDoubleClick={(e) => {
                      if (viewOnly || !(e.target as HTMLElement).closest('.webapps-item-name') || !renameClick(e)) return;
                      setRenaming(app.id);
                    }}
                  >
                    <span className="webapps-item-mark">
                      <AppIcon app={app} className="webapps-item-icon" />
                      {profile && (
                        <span className="browser-profile-dot webapps-item-profile" style={{ backgroundColor: profile.color }} aria-hidden />
                      )}
                    </span>
                    <span className="webapps-item-name ellipsis">{app.name}</span>
                    <span className="webapps-item-place muted ellipsis">{place}</span>
                    {shown ? (
                      <StatusDot status="running" title={t('browser.webApps.isOpen')} />
                    ) : (
                      <span className="webapps-item-dot" aria-hidden />
                    )}
                  </span>
                </Tooltip>
              );
            }}
          />
        </div>
      )}
    </section>
  );
}
