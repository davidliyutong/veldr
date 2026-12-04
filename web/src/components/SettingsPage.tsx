// The settings tab's page (Workspace.tsx shows it in place of the layout's
// tab), rendered from the definitions the hub serves (/api/settings,
// settings.ts), laid out as VS Code's: a search across the settings, a scope
// bar (the user's settings, then each machine's own), a list of pages
// (settings/pages.ts: the sections, the advanced ones last, and the app's
// own pages) and the page's settings, a control per type, a bar on settings
// changed from their default, a menu per setting (reset, copy its id or
// JSON), and settings.json opened in VS Code. What it shows (its page, scope
// and search) is the tab's (state/store.ts settingsTab), so it outlives a
// switch to another tab. A machine's scope lists the settings it can have
// its own value of, each following the user's value until set, and the
// machine's name, address and troubleshooting. In the desktop app on macOS
// the user's Terminal page ends with Full Disk Access
// (settings/FullDiskAccess.tsx). Labels are the i18n keys settings.<key>,
// settings.<key>.desc, settings.<key>.<option> and settings.group.<id>; a
// setting without them shows its key.

import { Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AlertTriangle,
  Copy as CopyIcon,
  Ellipsis,
  FileJson,
  Lock,
  Minus,
  Plus,
  Search,
  Server,
  Settings as SettingsIcon,
  X,
} from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { canOperateResource, useAccess } from '../access';
import { useStore, type SettingsView } from '../state/store';
import { GuiEnableButton, GuiMachineStatus } from '../gui/GuiMenus';
import { hasMessage, t } from '../i18n';
import { openMenu, type MenuEntry } from '../contextMenu';
import { SETTINGS_FIND_KEY, useFindTarget } from '../findTarget';
import { actions } from '../actions';
import { isMac, keysOf, useKeys } from '../keybindings';
import { commandLabel, commandShown } from '../keymap';
import {
  machineCodeText,
  failureText,
  isMachineAttempting,
  isMachineStoppedOrFailed,
  machineStatusLabel,
  validTarget,
  type MachineState,
} from '../lib/machine';
import { hostDetail, loadHosts, matchHosts, type SSHHost } from './AddMachineDialog';
import { conn } from '../lib/conn';
import {
  builtinSettingOwners,
  removeUnknownSettings,
  resetSetting,
  setSetting,
  useSettings,
  type SettingDef,
  type SettingProblem,
  type SettingState,
  type SettingValue,
} from '../settings';
import { commandMatches, KeyboardShortcuts } from './KeyboardShortcuts';
import { DeployProgress } from './DeployProgress';
import { FontPicker, type FontPickerKind } from './settings/FontPicker';
import { hostCaps } from '../host';
import { notificationPermission, onPermissionChange, requestNotifyPermission } from '../notify';
import { canOpenSettingsFile, openSettingsFile } from '../settingsFile';
import { ZOOM_KEY } from '../zoom';
import { colorKeys, ThemeColors, schemeLabel } from './settings/Colors';
import { ThemePicker } from './settings/ThemePicker';
import { materialsAvailable } from '../materials';
import { FullDiskAccess, fullDiskAccessMatches } from './settings/FullDiskAccess';
import { fullDiskAccessAvailable, localMachine } from '../fullDiskAccess';
import { PluginHeader, PluginsPage, PluginSwitch } from './settings/PluginsPage';
import { Performance } from './settings/Performance';
import { DependenciesPanel } from './settings/DependenciesPanel';
import { Picker, type PickerItem } from './Picker';
import {
  DOMAIN_LABEL_KEYS,
  domainOfPage,
  groupSettingsPages,
  KEYS_PAGE,
  MACHINE_PAGE,
  PLUGINS_PAGE,
  pageOf,
  pluginSettingsPage,
  sectionOwnerPlugin,
  settingsPages,
  useCoreControls,
  useCorePages,
  type Page,
  type SettingsDomainId,
} from './settings/pages';
import { enableSetting, ensurePluginLoaded, PluginSettingsBoundary, pluginSwitch, usePluginList } from '../plugins/registry';
import type { PluginDef, PluginSettingsDef } from '../plugins/api';

export function settingLabel(key: string): string {
  const k = `settings.${key}`;
  return hasMessage(k) ? t(k) : key;
}

/** A translation that may not exist. */
function maybe(k: string): string | undefined {
  return hasMessage(k) ? t(k) : undefined;
}

function desc(key: string): string | undefined {
  return maybe(`settings.${key}.desc`);
}

function optionLabel(key: string, option: string): string {
  const k = `settings.${key}.${option}`;
  return hasMessage(k) ? t(k) : option;
}

function sectionLabel(id: string): string {
  const k = `settings.section.${id}`;
  return hasMessage(k) ? t(k) : id;
}

function groupLabel(id: string): string {
  const k = `settings.group.${id}`;
  return hasMessage(k) ? t(k) : id;
}

/** Whether all whitespace-separated query words appear across the given text fields. */
export function matchesText(fields: readonly (string | undefined)[], q: string): boolean {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const text = fields.filter(Boolean).join(' ').toLowerCase();
  return words.every((w) => text.includes(w));
}

/** Whether a setting matches a search: its label, description, key or options. */
export function matchesSearch(d: Pick<SettingDef, 'key' | 'enum'> & { section?: string }, q: string): boolean {
  const options = (d.enum ?? []).map((o) => (d.key.startsWith('terminal.colorScheme.') ? schemeLabel(o) : optionLabel(d.key, o)));
  return matchesText([settingLabel(d.key), desc(d.key), d.key, d.section ? sectionLabel(d.section) : undefined, ...options], q);
}

/** A problem of the settings file as shown. */
export function problemText(p: SettingProblem): string {
  const where = p.key ? (p.machine ? `${p.key} (${p.machine})` : p.key) : '';
  const code = `settings.problem.${p.code}`;
  const what = hasMessage(code) ? t(code) : p.code;
  return [where, what, p.detail].filter(Boolean).join(' · ');
}

/** Settings the generic rows leave out: the theme colors are the colors
 * page's swatches; Option as Meta exists on macOS only, the zoom in the
 * desktop app only (browsers zoom pages themselves), the window's material
 * and opacity where the desktop app can draw a material (materials.ts), and
 * legacy `chat.lastModel.*` MRU keys kept hidden from user-editable settings. */
function shownInRows(d: SettingDef): boolean {
  if (d.key.startsWith('terminal.colors.')) return false;
  if (d.key.startsWith('chat.lastModel.')) return false;
  if (d.key === 'terminal.optionIsMeta' && !isMac) return false;
  if (d.key === ZOOM_KEY && !hostCaps().zoom) return false;
  if ((d.key === 'window.material' || d.key === 'window.opacity') && !materialsAvailable()) return false;
  return true;
}

/** Whether a machine can have its own value of a setting. */
export function machineScoped(d: SettingDef, m: Pick<MachineState, 'kind'>): boolean {
  return d.scope === 'machine' || (d.scope === 'remote-machine' && m.kind !== 'local');
}

/** A machine as the scope's list shows it: its state, name and address. */
function machineItem(m: MachineState): PickerItem {
  return {
    value: m.id,
    label: m.label,
    description: m.kind === 'local' ? (m.info?.hostname ?? t('settings.scope.thisComputer')) : (m.target ?? m.platform),
    icon: <span className={`mstatus ms-${m.status}`} aria-hidden />,
    keywords: [m.platform, m.target].filter(Boolean).join(' '),
  };
}

/** Lists longer than this are searchable pickers rather than segmented
 * controls or native selects. */
const SEGMENTS = 4;

/** The settings tab's page while the tab is open (Workspace.tsx shows it in
 * the tab's panel while the tab is the one shown). */
export function SettingsPage() {
  const view = useStore((s) => s.settingsTab?.view);
  return view ? <SettingsBody view={view} /> : null;
}

function SettingsBody({ view }: { view: SettingsView }) {
  const setView = useStore((s) => s.setSettingsView);
  const st = useSettings();
  const caps = useAccess((s) => s.capabilities);
  const viewOnly = useStore((s) => s.viewOnly) || st.viewOnly;
  const machines = useStore(useShallow((s) => s.order.map((id) => s.machines[id]).filter(Boolean)));
  const page = pageOf(view);
  const query = view.query ?? '';
  const setQuery = (q: string) => setView({ query: q });
  const [visit, setVisit] = useState(0);
  const [depsRev, setDepsRev] = useState(0);
  const [searchPluginError, setSearchPluginError] = useState<string>();
  const keysState = useKeys();
  const keysFile = keysState.file;
  const plugins = usePluginList((s) => s.list);
  const core = useCorePages((s) => s.list);
  const webAppsAvailable = hostCaps().webApps;
  const rootRef = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);

  // Shown, the tab gives the keyboard to its search.
  useEffect(() => search.current?.focus({ preventScroll: true }), []);

  useFindTarget(SETTINGS_FIND_KEY, rootRef, {
    open(seed?: string) {
      if (seed) setQuery(seed);
      search.current?.focus({ preventScroll: true });
      search.current?.select();
    },
    close() {
      if (query) setQuery('');
    },
  });

  // A scope of a machine that is gone (or not listed yet) is the user's.
  const machine = view.machine ? machines.find((m) => m.id === view.machine) : undefined;
  const scope = machine?.id ?? '';
  const effectiveViewOnly = machine && caps ? !canOperateResource(caps, 'machine', machine.id) : viewOnly;
  const defs = useMemo(
    () =>
      st.defs.filter((d) => shownInRows(d) || d.key.startsWith('terminal.colors.')).filter((d) => !machine || machineScoped(d, machine)),
    [st.defs, machine],
  );
  const sections = st.sections.filter((s) => defs.some((d) => d.section === s.id && shownInRows(d)));
  const pages = settingsPages({ shown: sections, all: st.sections, plugins, core, machine: !!machine, webApps: webAppsAvailable });
  const navGroups = useMemo(() => groupSettingsPages(machine ? pages.filter((p) => p.id !== MACHINE_PAGE) : pages), [pages, machine]);
  const current = pages.some((p) => p.id === page) ? page : pages[0]?.id;
  const currentPage = pages.find((x) => x.id === current);
  const currentPlugin = plugins.find((p) => p.id === currentPage?.plugin);
  const currentPluginId = currentPlugin?.id;
  useEffect(() => {
    if (currentPluginId)
      void ensurePluginLoaded(currentPluginId).catch((err) => console.warn(`plugin ${currentPluginId}: failed to load`, err));
  }, [currentPluginId]);
  const CurrentExtra = currentPlugin?.settings?.section === current ? currentPlugin.settings.extra : undefined;
  const currentLayout = currentPlugin?.settings?.section === current ? currentPlugin.settings.layout : undefined;
  /** A page's name: a core page's, its section's, else its plugin's (a page for extra alone). */
  const pageLabel = (id: string) => {
    const own = core.find((p) => p.id === id);
    if (own) return own.label();
    if (hasMessage(`settings.section.${id}`)) return sectionLabel(id);
    const p = plugins.find((x) => x.id === sectionOwnerPlugin(id, st.sections, plugins));
    return p ? t(p.title) : id;
  };
  /** A page's name in the navigation. */
  const navLabel = (id: string) =>
    id === KEYS_PAGE ? t('settings.section.keyboard') : id === MACHINE_PAGE ? t('settings.machine.overview') : pageLabel(id);
  /** Whether a page lists its own settings, which may be modified. */
  const ownRows = (p: Page) => p.id !== KEYS_PAGE && p.id !== MACHINE_PAGE && !p.core;
  const searching = query.trim() !== '';
  const matching = defs.filter((d) => shownInRows(d) && matchesSearch(d, query));
  // Expanded search: matching pages/domains, plugins, and keyboard shortcuts.
  const matchingPages = useMemo(() => {
    if (!searching) return [];
    const entries: { key: string; page: string; row?: string; label: string; domain: SettingsDomainId; keywords: string[] }[] = pages.map(
      (p) => ({
        key: p.id,
        page: p.id,
        label: navLabel(p.id),
        domain: domainOfPage(p),
        keywords: p.id === KEYS_PAGE ? ['shortcuts', 'keybindings'] : p.id === 'codeServer' ? ['vscode'] : [],
      }),
    );
    if (!machine && webAppsAvailable && pages.some((p) => p.id === 'browser')) {
      entries.push({
        key: 'browser:webApps',
        page: 'browser',
        row: 'webApps',
        label: `${pageLabel('browser')} › ${t('browser.webApps.settingsTitle')}`,
        domain: 'plugins',
        keywords: ['webapps', 'web apps', 'profiles', 'browser'],
      });
    }
    return entries.filter((e) => matchesText([e.label, e.page, t(DOMAIN_LABEL_KEYS[e.domain]), ...e.keywords], query));
  }, [searching, pages, machine, webAppsAvailable, query, core, plugins, st.sections]);
  const matchingPlugins = useMemo(
    () =>
      searching && !machine
        ? plugins.filter((p) => matchesText([t(p.title), p.description ? t(p.description) : undefined, p.id], query))
        : [],
    [searching, machine, plugins, query],
  );
  const matchingShortcutsCount = useMemo(
    () =>
      searching && !machine
        ? keysState.commands.filter(
            (c) => commandShown(c.id) && commandMatches(commandLabel(c.id), c.id, keysOf(keysState.effective, c.id), query),
          ).length
        : 0,
    [searching, machine, keysState.commands, keysState.effective, query],
  );
  // The Terminal page's Full Disk Access row (desktop app on macOS), found
  // by a search of the user's settings too.
  const fdaFound = searching && !machine && fullDiskAccessAvailable() && !!localMachine() && fullDiskAccessMatches(query);
  const fileProblems = st.problems.filter((p) => !p.key || !st.defs.some((d) => d.key === p.key));
  const modifiedIn = (section: string) =>
    defs.some(
      (d) =>
        d.section === section && (machine ? st.values[d.key]?.machines?.[machine.id] !== undefined : st.values[d.key]?.source === 'global'),
    );
  const go = (id: string, row?: string) => {
    setView({ query: '', page: id, ...(row !== undefined ? { row } : {}) });
    // A page with pages of its own (a plugin's layout, a core page) starts over.
    setVisit((v) => v + 1);
  };
  const dualFiles = current !== KEYS_PAGE && Boolean(st.uiFile && st.file && st.uiFile !== st.file);
  const navPickerItems: PickerItem[] = [
    ...(machine
      ? [
          {
            value: MACHINE_PAGE,
            label: navLabel(MACHINE_PAGE),
          },
        ]
      : []),
    ...navGroups.flatMap((g) =>
      g.pages.map((s) => ({
        value: s.id,
        label: navLabel(s.id),
        group: t(g.labelKey),
        description: ownRows(s) && modifiedIn(s.id) ? t('settings.modifiedHere') : undefined,
      })),
    ),
  ];
  const renderNavButton = (s: Page) => {
    const def = s.plugin === undefined ? undefined : plugins.find((x) => x.id === s.plugin);
    const off = !!def && !pluginSwitch(def, st.values, st.client);
    return (
      <button
        key={s.id}
        data-page={s.id}
        className={[!searching && current === s.id && 'on', off && 'off'].filter(Boolean).join(' ')}
        title={off ? t('plugins.page.off', { plugin: pageLabel(s.id) }) : undefined}
        onClick={() => go(s.id)}
      >
        <span className="ellipsis">{navLabel(s.id)}</span>
        {ownRows(s) && modifiedIn(s.id) && <span className="nav-dot" title={t('settings.modifiedHere')} />}
      </button>
    );
  };
  // The machines that can have their own values, chosen in a searchable
  // list beside User (as VS Code's folder settings): any number fits.
  const scopeMachines = machines.filter((m) => st.defs.some((d) => machineScoped(d, m)));
  const chooseScope = (id: string) => {
    const m = machines.find((x) => x.id === id);
    const keep = !m || page === MACHINE_PAGE || st.defs.some((d) => d.section === page && machineScoped(d, m));
    setView({ machine: id || undefined, page: keep ? page : MACHINE_PAGE });
  };
  /** The rows of a section, as its page shows them. */
  const sectionRows = (id: string) => (
    <SectionView
      id={id}
      defs={defs.filter((d) => d.section === id)}
      heading
      machine={machine}
      viewOnly={effectiveViewOnly}
      fullDiskAccess={id === 'terminal' && !machine}
    />
  );
  const Core = currentPage?.core?.component;

  return (
    <div className="settings-page" ref={rootRef} aria-label={t('settings.title')}>
      <div className="settings-head">
        <label className="settings-search">
          <Search />
          <input
            ref={search}
            value={query}
            placeholder={current === KEYS_PAGE ? t('keys.search') : t('settings.search')}
            aria-label={t('settings.search')}
            spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              // Escape clears the search; the tab stays (Close Tab closes it).
              if (e.key === 'Escape' && query) {
                stopEscape(e);
                setQuery('');
              }
            }}
          />
          {query && (
            <button className="icon" title={t('settings.clearSearch')} onClick={() => setQuery('')}>
              <X />
            </button>
          )}
        </label>
        {current === KEYS_PAGE ? (
          <OpenFileButton file={keysFile} which="keys" owner="ui" />
        ) : dualFiles ? (
          <div className="settings-files">
            <OpenFileButton file={st.uiFile} which="ui" owner="ui" label={t('settings.file.ui')} />
            <OpenFileButton file={st.file} which="hub" owner="backend" label={t('settings.file.hub')} />
          </div>
        ) : (
          <OpenFileButton file={st.file || st.uiFile} which="settings" owner="all" />
        )}
      </div>
      <div className="settings-scopes" role="group" aria-label={t('settings.scope')}>
        <button aria-pressed={!scope} className={!scope ? 'on' : ''} title={t('settings.scope.userHint')} onClick={() => chooseScope('')}>
          {t('settings.scope.user')}
        </button>
        {scopeMachines.length > 0 && (
          <Picker
            className={`settings-scope-machine ${scope ? 'on' : ''}`}
            items={scopeMachines.map(machineItem)}
            value={machine?.id}
            noneLabel={t('settings.scope.machine')}
            placeholder={t('settings.scope.findMachine')}
            label={t('settings.scope.machines')}
            aria-label={machine ? t('settings.scope.machineHint', { machine: machine.label }) : t('settings.scope.machines')}
            keepOrder
            onChange={chooseScope}
          />
        )}
      </div>
      <div className="settings-main">
        {/* A phone's width has no room for the list of pages: a searchable list instead. */}
        <div className="settings-nav-pick">
          <Picker
            items={navPickerItems}
            value={current}
            keepOrder
            label={t('settings.sections')}
            aria-label={t('settings.sections')}
            onChange={(id) => go(id)}
          />
        </div>
        <nav className="settings-nav" aria-label={t('settings.sections')}>
          {machine && renderNavButton({ id: MACHINE_PAGE })}
          {navGroups.map((g) => (
            <div key={g.id} className="settings-nav-group" data-domain={g.id}>
              <div className="settings-nav-heading">{t(g.labelKey)}</div>
              {g.pages.map(renderNavButton)}
            </div>
          ))}
        </nav>
        <div className="settings-body">
          <div className="settings-content">
            {effectiveViewOnly && <p className="settings-note">{t('settings.viewOnly')}</p>}
            {!st.loaded && <p className="error small">{t('settings.error.network')}</p>}
            {fileProblems.length > 0 && current !== KEYS_PAGE && (
              <div className="settings-problems">
                <AlertTriangle />
                <div>
                  <div>{t('settings.problems')}</div>
                  {fileProblems.map((p, i) => (
                    <div key={i} className="muted small">
                      {problemText(p)}
                    </div>
                  ))}
                  {!viewOnly && fileProblems.some((p) => p.code === 'unknown') && <RemoveUnknown />}
                </div>
              </div>
            )}
            {current === KEYS_PAGE && !machine ? (
              <KeyboardShortcuts query={query} viewOnly={viewOnly} />
            ) : searching ? (
              <>
                {matchingPages.length > 0 && (
                  <section className="settings-search-group" data-search-group="pages">
                    <h4 className="settings-group">{t('settings.search.pages')}</h4>
                    <div className="settings-search-pills">
                      {matchingPages.map((entry) => (
                        <button
                          key={entry.key}
                          type="button"
                          className="settings-search-pill"
                          data-jump-page={entry.page}
                          data-jump-row={entry.row}
                          onClick={() => go(entry.page, entry.row)}
                        >
                          <span className="settings-search-pill-label">{entry.label}</span>
                          <span className="settings-search-pill-domain">{t(DOMAIN_LABEL_KEYS[entry.domain])}</span>
                        </button>
                      ))}
                    </div>
                  </section>
                )}
                {matchingPlugins.length > 0 && (
                  <section className="settings-search-group" data-search-group="plugins">
                    <h4 className="settings-group">{t('settings.search.plugins')}</h4>
                    {searchPluginError && <p className="error small">{searchPluginError}</p>}
                    <div className="settings-search-plugins">
                      {matchingPlugins.map((p) => {
                        const Icon = p.icon;
                        const target = pluginSettingsPage(p, st.sections, st.defs, webAppsAvailable);
                        return (
                          <div key={p.id} className="settings-search-plugin plugin-row" data-plugin={p.id}>
                            <Icon className="plugin-icon" />
                            <div className="plugin-text">
                              <div className="setting-title">{t(p.title)}</div>
                              {p.description && <div className="muted small">{t(p.description)}</div>}
                            </div>
                            {target && (
                              <button
                                type="button"
                                className="icon plugin-settings"
                                title={t('plugins.page.settings', { plugin: t(p.title) })}
                                aria-label={t('plugins.page.settings', { plugin: t(p.title) })}
                                onClick={() => go(target)}
                              >
                                <SettingsIcon />
                              </button>
                            )}
                            <PluginSwitch p={p} viewOnly={viewOnly} onError={setSearchPluginError} />
                          </div>
                        );
                      })}
                    </div>
                  </section>
                )}
                {sections
                  .filter((s) => matching.some((d) => d.section === s.id) || (s.id === 'terminal' && fdaFound))
                  .map((s) => (
                    <SectionView
                      key={s.id}
                      id={s.id}
                      defs={matching.filter((d) => d.section === s.id)}
                      heading
                      machine={machine}
                      viewOnly={effectiveViewOnly}
                      fullDiskAccess={s.id === 'terminal' && fdaFound}
                    />
                  ))}
                {!machine && matchingShortcutsCount > 0 && (
                  <div className="settings-search-shortcuts" data-search-group="shortcuts">
                    <div className="settings-search-shortcuts-head">
                      <button
                        type="button"
                        className="link small"
                        data-open-shortcuts=""
                        onClick={() => setView({ page: KEYS_PAGE, query })}
                      >
                        {t('settings.search.openShortcuts')}
                      </button>
                    </div>
                    <KeyboardShortcuts query={query} viewOnly={viewOnly} embedded />
                  </div>
                )}
                {matchingPages.length === 0 &&
                  matchingPlugins.length === 0 &&
                  matching.length === 0 &&
                  !fdaFound &&
                  matchingShortcutsCount === 0 && <p className="muted pad">{t('settings.noMatch')}</p>}
              </>
            ) : current === MACHINE_PAGE && machine ? (
              <MachinePage m={machine} viewOnly={effectiveViewOnly} onReplaced={(id) => setView({ machine: id, page: MACHINE_PAGE })} />
            ) : current === PLUGINS_PAGE && !machine ? (
              <PluginsPage viewOnly={viewOnly} onOpen={go} />
            ) : Core ? (
              <Suspense fallback={null}>
                <Core viewOnly={viewOnly} visit={visit} section={sectionRows} />
              </Suspense>
            ) : (
              <SectionView
                id={current}
                title={pageLabel(current)}
                defs={defs.filter((d) => d.section === current)}
                machine={machine}
                viewOnly={effectiveViewOnly}
                fullDiskAccess={current === 'terminal' && !machine}
                layout={currentLayout}
                plugin={currentPlugin}
                visit={visit}
                onSaved={current === 'deps' ? (k) => k.startsWith('deps.') && setDepsRev((n) => n + 1) : undefined}
                header={
                  currentPlugin && (
                    <PluginHeader
                      p={currentPlugin}
                      viewOnly={viewOnly}
                      withSwitch={!machine && !defs.some((d) => d.section === current && d.key === enableSetting(currentPlugin, st.client))}
                    />
                  )
                }
                footer={
                  (CurrentExtra && !machine && currentPlugin && (
                    <PluginSettingsBoundary
                      plugin={t(currentPlugin.title)}
                      pluginId={currentPlugin.id}
                      resetKey={`extra:${current}:${visit}`}
                    >
                      <CurrentExtra viewOnly={viewOnly} />
                    </PluginSettingsBoundary>
                  )) ||
                  (current === 'performance' && !machine && <Performance />) ||
                  (current === 'deps' && !machine && (
                    <DependenciesPanel key={depsRev} viewOnly={viewOnly} isAdmin={caps?.canAdmin === true} />
                  ))
                }
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/** Removes the unknown keys from the settings file. */
function RemoveUnknown() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  return (
    <div className="settings-problems-actions">
      <button
        type="button"
        className="sm"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          void removeUnknownSettings().then((e) => {
            setBusy(false);
            setError(e);
          });
        }}
      >
        {t('settings.removeUnknown')}
      </button>
      {error && <span className="error small">{error}</span>}
    </div>
  );
}

/** Opens settings.json (or keybindings.json) in an editor on the hub's own
 * machine, where the file is (openPath); without one (a hub on Windows,
 * view only, or a local UI file while connected to a remote Hub) it copies
 * the file's path. */
function OpenFileButton({
  file,
  which,
  owner = 'all',
  label,
}: {
  file: string;
  which: 'settings' | 'keys' | 'ui' | 'hub';
  owner?: 'ui' | 'backend' | 'all';
  label?: string;
}) {
  const canOpen = useStore(() => canOpenSettingsFile(owner));
  if (!file) return null;
  const name = file.split(/[\\/]/).pop() ?? file;
  const tooltip = t(canOpen ? 'settings.openFile' : 'settings.copyFilePath', { file: name, path: file });
  return (
    <button
      type="button"
      className={label ? 'settings-file-btn sm' : 'icon'}
      title={tooltip}
      aria-label={label ? `${label} — ${tooltip}` : tooltip}
      data-file={which}
      onClick={() => {
        if (!openSettingsFile(file, owner)) {
          void navigator.clipboard?.writeText(file).catch(() => {});
          useStore.getState().toast(t('transfers.copied', { path: file }));
        }
      }}
    >
      <FileJson />
      {label && <span>{label}</span>}
    </button>
  );
}

function SectionView({
  id,
  title,
  defs,
  heading,
  machine,
  viewOnly,
  fullDiskAccess,
  layout: Layout,
  plugin,
  visit = 0,
  onSaved,
  header,
  footer,
}: {
  id: string;
  /** The page's title, when not the section's (a plugin's page). */
  title?: string;
  /** Before the settings (a plugin and its switch) and after them (a plugin's extra). */
  header?: ReactNode;
  footer?: ReactNode;
  /** A plugin's own layout of the rows (PluginSettingsDef.layout), which
   * draws the header where its first page starts, and how often the page
   * was chosen in the list. */
  layout?: PluginSettingsDef['layout'];
  /** The plugin owning this section's layout, wrapped in PluginSettingsBoundary. */
  plugin?: PluginDef;
  visit?: number;
  onSaved?: (key: string) => void;
  defs: SettingDef[];
  heading?: boolean;
  machine?: MachineState;
  viewOnly: boolean;
  /** With the Full Disk Access row, which shows itself only where it applies. */
  fullDiskAccess?: boolean;
}) {
  const values = useSettings((s) => s.values);
  const problems = useSettings((s) => s.problems);
  const [error, setError] = useState<string>();
  const rows = defs.filter(shownInRows);
  const schemes = rows.filter((d) => d.key.startsWith('terminal.colorScheme.'));
  const rowsOf = (list: SettingDef[]) =>
    list.map((d, i) => (
      <div key={d.key}>
        {d.group && d.group !== list[i - 1]?.group && <h4 className="settings-group">{groupLabel(d.group)}</h4>}
        <SettingRow
          d={d}
          state={values[d.key]}
          problems={problems.filter((p) => p.key === d.key && (machine ? p.machine === machine.id : !p.machine))}
          machine={machine}
          viewOnly={viewOnly}
          onSaved={onSaved}
        />
      </div>
    ));
  const plain = rows.filter((d) => !schemes.includes(d));
  const layoutEl = Layout ? (
    <Layout
      viewOnly={viewOnly}
      defs={plain}
      rows={rowsOf}
      lead={header}
      footer={footer ? <Suspense fallback={null}>{footer}</Suspense> : undefined}
      machine={machine?.id}
      visit={visit}
    />
  ) : null;
  return (
    <section className="settings-section">
      {heading && <h3>{sectionLabel(id)}</h3>}
      {!heading && <h2 className="settings-page-title">{title ?? sectionLabel(id)}</h2>}
      {machine && !heading && <p className="settings-note">{t('settings.scope.machineNote', { machine: machine.label })}</p>}
      {!Layout && header}
      {error && <p className="error small">{error}</p>}
      {/* The colors page: a scheme and own colors per theme. */}
      {!machine &&
        schemes.map((d) => (
          <ThemeColors key={d.key} theme={d.key.endsWith('.dark') ? 'dark' : 'light'} scheme={d} viewOnly={viewOnly} onError={setError} />
        ))}
      {Layout ? (
        plugin ? (
          <PluginSettingsBoundary plugin={t(plugin.title)} pluginId={plugin.id} resetKey={`layout:${id}:${machine?.id ?? ''}:${visit}`}>
            {layoutEl}
          </PluginSettingsBoundary>
        ) : (
          <Suspense fallback={null}>{layoutEl}</Suspense>
        )
      ) : (
        <>
          {rowsOf(plain)}
          {footer && <Suspense fallback={null}>{footer}</Suspense>}
        </>
      )}
      {fullDiskAccess && <FullDiskAccess viewOnly={viewOnly} />}
      {id === 'gui' && machine && machine.kind !== 'local' && (
        <div className="setting">
          <div className="setting-head">
            <span className="setting-title">{t('gui.display')}</span>
          </div>
          <div className="setting-control row-gap">
            <GuiMachineStatus m={machine.id} />
            <GuiEnableButton m={machine.id} disabled={viewOnly} />
          </div>
        </div>
      )}
    </section>
  );
}

/** One setting in a scope: in the user's, its global value (the default
 * until set); in a machine's, the machine's own value, or the user's value
 * it follows until set. */
function SettingRow({
  d,
  state,
  problems,
  machine,
  viewOnly,
  onSaved,
}: {
  d: SettingDef;
  state?: SettingState;
  problems: SettingProblem[];
  machine?: MachineState;
  viewOnly: boolean;
  onSaved?: (key: string) => void;
}) {
  const [error, setError] = useState<string>();
  // Opened at this row (openSettings({row: key})): it is brought into view.
  const asked = useStore((s) => s.settingsTab?.view.row === d.key);
  const rowRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (asked) rowRef.current?.scrollIntoView?.({ block: 'center' });
  }, [asked]);
  const own = machine ? state?.machines?.[machine.id] : undefined;
  const global = state?.value ?? d.default;
  const value = machine ? (own ?? global) : global;
  const locked = !!state?.locked;
  const modified = machine ? own !== undefined : state?.source === 'global';
  // A setting of the hub's administrators (remote.*), wherever it is shown.
  const isAdmin = useAccess((s) => s.capabilities?.canAdmin === true);
  const adminOnly = d.admin === true && !isAdmin;
  const disabled = viewOnly || locked || adminOnly;
  const otherMachines = useStore(
    useShallow((s) =>
      machine
        ? []
        : Object.keys(state?.machines ?? {})
            .map((id) => s.machines[id])
            .filter(Boolean),
    ),
  );
  // The language is read once, when the page starts.
  const done = (err: string | undefined) => {
    if (err) setError(err);
    else {
      onSaved?.(d.key);
      if (d.key === 'appearance.language') location.reload();
    }
  };
  const save = async (v: SettingValue | undefined) => {
    setError(undefined);
    if (v === undefined) return done(await resetSetting(d.key, machine?.id));
    if (JSON.stringify(v) === JSON.stringify(machine ? own : value)) return;
    const err = await setSetting(d.key, v, machine?.id);
    done(err);
    if (!err && d.key === 'notifications.system' && v === true) void requestNotifyPermission({ force: true });
  };
  const reset = () => void save(undefined);
  const menu = (): MenuEntry[] => [
    { label: t('settings.reset'), disabled: disabled || !modified, run: reset },
    'sep',
    { label: t('settings.copyId'), run: () => void navigator.clipboard?.writeText(d.key).catch(() => {}) },
    {
      label: t('settings.copyJson'),
      run: () => void navigator.clipboard?.writeText(`"${d.key}": ${JSON.stringify(value)}`).catch(() => {}),
    },
  ];
  const description = desc(d.key);
  const owner = d.owner ?? builtinSettingOwners[d.key];
  return (
    <div
      className={`setting ${modified ? 'modified' : ''} ${asked ? 'asked' : ''}`}
      data-key={d.key}
      ref={rowRef}
      onContextMenu={(e) => !(e.target as HTMLElement).closest('input, select') && openMenu(e, menu())}
    >
      <div className="setting-head">
        <span className="setting-title">{settingLabel(d.key)}</span>
        {owner && (
          <span
            className={`setting-scope-badge setting-scope-${owner}`}
            data-owner={owner}
            title={t(owner === 'ui' ? 'settings.owner.uiHint' : 'settings.owner.backendHint')}
          >
            {t(owner === 'ui' ? 'settings.owner.ui' : 'settings.owner.backend')}
          </span>
        )}
        {modified && <span className="setting-badge">{t(machine ? 'settings.ownValue' : 'settings.modified')}</span>}
        <button
          className="icon setting-more"
          title={t('settings.more')}
          aria-label={t('settings.more')}
          onClick={(e) => openMenu(e, menu())}
        >
          <Ellipsis />
        </button>
      </div>
      {description && d.type !== 'bool' && <div className="setting-desc">{description}</div>}
      <div className="setting-control">
        {machine ? (
          <MachineControl d={d} own={own} inherited={global} disabled={disabled} onChange={save} />
        ) : (
          <Control d={d} value={value} disabled={disabled} onChange={save} />
        )}
      </div>
      {!machine && d.key === 'notifications.system' && <NotificationPermissionStatus enabled={value === true} />}
      {locked && (
        <div className="settings-locked small">
          <Lock /> {t('settings.lockedByFlag', { flag: `--${d.flag ?? d.key}` })}
        </div>
      )}
      {adminOnly && !locked && (
        <div className="settings-locked small" data-admin-only="">
          <Lock /> {t('settings.adminOnly')}
        </div>
      )}
      {otherMachines.length > 0 && (
        <div className="muted small">
          {t('settings.alsoModifiedIn')}{' '}
          {otherMachines.map((m, i) => (
            <span key={m.id}>
              {i > 0 && ', '}
              <button className="link" onClick={() => useStore.getState().openSettings({ machine: m.id, page: d.section })}>
                {m.label}
              </button>
            </span>
          ))}
        </div>
      )}
      {problems.map((p, i) => (
        <div key={i} className="error small">
          {t('settings.problemInFile', { problem: problemText({ ...p, key: undefined, machine: undefined }) })}
        </div>
      ))}
      {error && <div className="error small">{error}</div>}
    </div>
  );
}

function Control({
  d,
  value,
  disabled,
  onChange,
}: {
  d: SettingDef;
  value: SettingValue;
  disabled: boolean;
  onChange(v: SettingValue): void;
}) {
  // The app's own control for the setting (pages.ts registerCoreControl),
  // else a plugin's (PluginSettingsDef.controls).
  const plugins = usePluginList((s) => s.list);
  const CoreControl = useCoreControls((s) => s.list.find((c) => c.matches(d.key))?.component);
  if (CoreControl)
    return (
      <Suspense fallback={null}>
        <CoreControl d={d} value={value} disabled={disabled} onChange={onChange} />
      </Suspense>
    );
  const ownerPlugin = plugins.find((p) => p.settings?.controls?.[d.key]);
  const PluginControl = ownerPlugin?.settings?.controls?.[d.key];
  if (ownerPlugin && PluginControl)
    return (
      <PluginSettingsBoundary plugin={t(ownerPlugin.title)} pluginId={ownerPlugin.id} resetKey={`control:${d.key}`}>
        <PluginControl d={d} value={value} disabled={disabled} onChange={onChange} />
      </PluginSettingsBoundary>
    );
  switch (d.type) {
    case 'bool':
      return (
        <label className="setting-check">
          <input type="checkbox" checked={value === true} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
          <span>{desc(d.key) ?? settingLabel(d.key)}</span>
        </label>
      );
    case 'enum':
      if (d.key === 'appearance.colorTheme')
        return <ThemePicker value={String(value)} disabled={disabled} onChange={(id) => onChange(id)} />;
      return (d.enum ?? []).length > SEGMENTS ? (
        <Picker
          items={(d.enum ?? []).map((o) => ({ value: o, label: optionLabel(d.key, o) }))}
          value={String(value)}
          disabled={disabled}
          keepOrder
          label={settingLabel(d.key)}
          aria-label={settingLabel(d.key)}
          onChange={(v) => onChange(v)}
        />
      ) : (
        <div className="segmented" role="radiogroup" aria-label={settingLabel(d.key)}>
          {(d.enum ?? []).map((o) => (
            <button
              key={o}
              role="radio"
              aria-checked={o === value}
              className={o === value ? 'on' : ''}
              disabled={disabled}
              onClick={() => onChange(o)}
            >
              {optionLabel(d.key, o)}
            </button>
          ))}
        </div>
      );
    case 'number':
      return <NumberInput d={d} value={value as number} disabled={disabled} onChange={onChange} />;
    case 'color':
      return (
        <input
          type="color"
          className="settings-color"
          value={String(value)}
          disabled={disabled}
          aria-label={settingLabel(d.key)}
          onChange={(e) => onChange(e.target.value)}
        />
      );
    case 'list':
      return <ListEditor d={d} value={value as string[]} disabled={disabled} onChange={onChange} />;
    default: {
      const fontKind: Record<string, FontPickerKind> = {
        'terminal.fontFamily': 'terminal',
        'terminal.cjkFontFamily': 'terminal-cjk',
        'appearance.uiFontFamily': 'ui',
        'appearance.uiCjkFontFamily': 'ui-cjk',
      };
      return fontKind[d.key] ? (
        <FontPicker kind={fontKind[d.key]} value={String(value)} disabled={disabled} onChange={onChange} />
      ) : (
        <TextInput d={d} value={String(value)} disabled={disabled} onChange={onChange} />
      );
    }
  }
}

/** The item of a machine's list that follows the user's value. */
const INHERIT = '\0inherit';

/** A machine's own value: "Same as User (value)" or a value of its own. */
function MachineControl({
  d,
  own,
  inherited,
  disabled,
  onChange,
}: {
  d: SettingDef;
  own?: SettingValue;
  inherited: SettingValue;
  disabled: boolean;
  onChange(v: SettingValue | undefined): void;
}) {
  if (d.type === 'bool' || d.type === 'enum') {
    const options = d.type === 'bool' ? ['true', 'false'] : (d.enum ?? []);
    const parse = (raw: string): SettingValue => (d.type === 'bool' ? raw === 'true' : raw);
    // A long list is searchable; On and Off or a few options stay a native
    // select, the user's value first.
    if (options.length > SEGMENTS)
      return (
        <Picker
          items={[
            { value: INHERIT, label: t('settings.inherit', { value: valueLabel(d, inherited) }) },
            ...options.map((o) => ({ value: o, label: valueLabel(d, parse(o)) })),
          ]}
          value={own === undefined ? INHERIT : String(own)}
          disabled={disabled}
          keepOrder
          label={settingLabel(d.key)}
          aria-label={settingLabel(d.key)}
          onChange={(v) => onChange(v === INHERIT ? undefined : parse(v))}
        />
      );
    return (
      <select
        value={own === undefined ? '' : String(own)}
        disabled={disabled}
        aria-label={settingLabel(d.key)}
        onChange={(e) => onChange(e.target.value === '' ? undefined : parse(e.target.value))}
      >
        <option value="">{t('settings.inherit', { value: valueLabel(d, inherited) })}</option>
        {options.map((o) => (
          <option key={o} value={o}>
            {valueLabel(d, parse(o))}
          </option>
        ))}
      </select>
    );
  }
  // Text: empty follows the user's value.
  return (
    <TextInput
      d={d}
      value={own === undefined ? '' : String(own)}
      placeholder={t('settings.inherit', {
        value: String(inherited) || (maybe(`settings.${d.key}.placeholder`) ?? t('settings.empty')),
      })}
      disabled={disabled}
      onChange={(v) => onChange(v === '' ? undefined : v)}
    />
  );
}

/** Escape restores a field, and goes no further (the search keeps its query). */
function stopEscape(e: React.KeyboardEvent) {
  e.stopPropagation();
  e.nativeEvent.stopImmediatePropagation();
}

/** A text field that saves on Enter or blur; Escape restores the value. */
function TextInput({
  d,
  value,
  placeholder,
  disabled,
  onChange,
}: {
  d: SettingDef;
  value: string;
  placeholder?: string;
  disabled: boolean;
  onChange(v: string): void;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const save = () => draft.trim() !== value && onChange(draft.trim());
  const ph = `settings.${d.key}.placeholder`;
  // Several lines: Enter starts a line, Cmd/Ctrl+Enter or leaving saves.
  if (d.multiline)
    return (
      <textarea
        className="settings-input settings-textarea"
        value={draft}
        disabled={disabled}
        spellCheck={false}
        rows={5}
        aria-label={settingLabel(d.key)}
        placeholder={placeholder ?? (hasMessage(ph) ? t(ph) : String(d.default))}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) save();
          if (e.key === 'Escape') {
            stopEscape(e);
            setDraft(value);
          }
        }}
        onBlur={save}
      />
    );
  return (
    <input
      className="settings-input"
      value={draft}
      disabled={disabled}
      spellCheck={false}
      aria-label={settingLabel(d.key)}
      placeholder={placeholder ?? (hasMessage(ph) ? t(ph) : String(d.default))}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') save();
        if (e.key === 'Escape') {
          stopEscape(e);
          setDraft(value);
        }
      }}
      onBlur={save}
    />
  );
}

/** How a number is written: grouped digits, no exponent. */
export function formatNumber(n: number | undefined): string {
  return n === undefined ? '' : n.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

/** A number with − and + buttons of the definition's step, its unit and its
 * range; typed values are saved on Enter or blur, out-of-range ones are
 * brought into the range. */
function NumberInput({ d, value, disabled, onChange }: { d: SettingDef; value: number; disabled: boolean; onChange(v: number): void }) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const step = d.step ?? 1;
  const clamp = (n: number) => {
    const r = Math.min(d.max ?? Infinity, Math.max(d.min ?? -Infinity, n));
    return d.integer ? Math.round(r) : Math.round(r * 1000) / 1000;
  };
  const save = (n: number) => {
    const v = clamp(n);
    setDraft(String(v));
    if (v !== value) onChange(v);
  };
  const commit = () => {
    const n = Number(draft.replace(/[\s,]/g, ''));
    if (draft.trim() === '' || !Number.isFinite(n)) setDraft(String(value));
    else save(n);
  };
  const unitKey = `settings.${d.key}.unit`;
  const unit = hasMessage(unitKey) ? t(unitKey) : '';
  const range =
    d.min !== undefined && d.max !== undefined ? t('settings.range', { min: formatNumber(d.min), max: formatNumber(d.max) }) : '';
  return (
    <div className="stepper" title={range}>
      <button
        className="icon"
        disabled={disabled || value <= (d.min ?? -Infinity)}
        aria-label={t('settings.decrease')}
        onClick={() => save(value - step)}
      >
        <Minus />
      </button>
      <input
        className="settings-input stepper-value"
        inputMode="decimal"
        value={draft}
        disabled={disabled}
        aria-label={settingLabel(d.key)}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit();
          else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault();
            save(value + (e.key === 'ArrowUp' ? step : -step));
          } else if (e.key === 'Escape') {
            stopEscape(e);
            setDraft(String(value));
          }
        }}
        onBlur={commit}
      />
      <button
        className="icon"
        disabled={disabled || value >= (d.max ?? Infinity)}
        aria-label={t('settings.increase')}
        onClick={() => save(value + step)}
      >
        <Plus />
      </button>
      {unit && <span className="muted small">{unit}</span>}
      {range && <span className="muted small stepper-range">{range}</span>}
    </div>
  );
}

/** A list of strings: with offered values, a searchable list of them with
 * check boxes that also adds any other value typed; without, a field that
 * adds one. Every value is a removable chip. */
function ListEditor({ d, value, disabled, onChange }: { d: SettingDef; value: string[]; disabled: boolean; onChange(v: string[]): void }) {
  const [draft, setDraft] = useState('');
  const options = d.options ?? [];
  const add = (raw: string) => {
    const v = raw.trim();
    if (v && !value.includes(v)) onChange([...value, v]);
  };
  const others = value.filter((v) => !options.includes(v));
  return (
    <div className="list-editor">
      {options.length > 0 && (
        <Picker
          multiple
          items={[...options, ...others].map((o) => ({ value: o, label: o }))}
          value={value}
          disabled={disabled}
          keepOrder
          noneLabel={t('settings.list.none')}
          placeholder={t('settings.list.search')}
          label={settingLabel(d.key)}
          aria-label={settingLabel(d.key)}
          create={(q) => (value.includes(q.trim()) ? undefined : t('settings.list.addValue', { value: q.trim() }))}
          onCreate={add}
          onChange={onChange}
        />
      )}
      <div className="list-items">
        {value.map((v) => (
          <span key={v} className="list-chip" title={v}>
            <span className="ellipsis">{v}</span>
            {!disabled && (
              <button
                className="icon"
                title={t('settings.list.remove', { item: v })}
                aria-label={t('settings.list.remove', { item: v })}
                onClick={() => onChange(value.filter((x) => x !== v))}
              >
                <X />
              </button>
            )}
          </span>
        ))}
        {!disabled && !options.length && (
          <span className="list-add">
            <input
              className="settings-input"
              value={draft}
              placeholder={maybe(`settings.${d.key}.placeholder`) ?? t('settings.list.addPlaceholder')}
              aria-label={t('settings.list.add')}
              spellCheck={false}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  add(draft);
                  setDraft('');
                }
                if (e.key === 'Escape' && draft) {
                  stopEscape(e);
                  setDraft('');
                }
              }}
            />
            <button
              disabled={!draft.trim()}
              onClick={() => {
                add(draft);
                setDraft('');
              }}
            >
              {t('settings.list.add')}
            </button>
          </span>
        )}
      </div>
    </div>
  );
}

/** A machine's page: its name (renamed in place), address (SSH targets replaced
 * atomically with a fresh id), connection and troubleshooting. */
function MachinePage({ m, viewOnly, onReplaced }: { m: MachineState; viewOnly: boolean; onReplaced: (id: string) => void }) {
  const busy = useStore((s) => s.hcBusy[m.id] === true);
  const sshLogin = useStore((s) => s.sshLogin);
  const usable = m.status === 'ready' && !viewOnly;
  const [name, setName] = useState(m.label);
  useEffect(() => setName(m.label), [m.label]);
  const [editingTarget, setEditingTarget] = useState(false);
  const [targetDraft, setTargetDraft] = useState(m.target ?? '');
  const [targetBad, setTargetBad] = useState(false);
  const [savingTarget, setSavingTarget] = useState(false);
  const [hosts, setHosts] = useState<SSHHost[]>([]);
  const [listed, setListed] = useState(false);
  const [sel, setSel] = useState(-1);
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    setEditingTarget(false);
    setTargetDraft(m.target ?? '');
    setTargetBad(false);
    setSavingTarget(false);
    setListed(false);
    setSel(-1);
    setFocused(false);
  }, [m.id, m.target]);
  useEffect(() => {
    if (!editingTarget) return;
    let live = true;
    void loadHosts().then((h) => live && setHosts(h));
    return () => {
      live = false;
    };
  }, [editingTarget]);
  const rename = () => {
    const v = name.trim();
    if (v && v !== m.label) void actions.renameMachine(m.id, v);
    else setName(m.label);
  };
  const startEditTarget = () => {
    setTargetDraft(m.target ?? '');
    setTargetBad(false);
    setSavingTarget(false);
    setEditingTarget(true);
    setListed(true);
    setSel(-1);
    setFocused(true);
  };
  const cancelEditTarget = () => {
    setEditingTarget(false);
    setTargetDraft(m.target ?? '');
    setTargetBad(false);
    setListed(false);
    setSel(-1);
  };
  const pickHost = (h: SSHHost) => {
    setTargetDraft(h.alias);
    setTargetBad(false);
    setListed(false);
    setSel(-1);
  };
  const saveTarget = async () => {
    if (savingTarget) return;
    const trimmed = targetDraft.trim();
    if (trimmed === (m.target ?? '')) {
      cancelEditTarget();
      return;
    }
    if (!validTarget(trimmed)) {
      setTargetBad(true);
      return;
    }
    setSavingTarget(true);
    const created = await actions.replaceMachineTarget(m.id, trimmed);
    setSavingTarget(false);
    if (created) {
      setEditingTarget(false);
      if (created.id !== m.id) onReplaced(created.id);
    }
  };
  const shownHosts = editingTarget && listed && focused ? matchHosts(hosts, targetDraft) : [];
  const attempting = isMachineAttempting(m);
  const stoppedOrFailed = isMachineStoppedOrFailed(m);
  return (
    <section className="settings-section">
      <h2 className="settings-page-title">{m.label}</h2>
      <div className="setting">
        <div className="setting-head">
          <span className="setting-title">{t('settings.machine.name')}</span>
        </div>
        <div className="setting-control row-gap">
          {!viewOnly ? (
            <input
              className="settings-input"
              value={name}
              aria-label={t('settings.machine.name')}
              spellCheck={false}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') rename();
                if (e.key === 'Escape') {
                  stopEscape(e);
                  setName(m.label);
                }
              }}
              onBlur={rename}
            />
          ) : (
            <span>{m.label}</span>
          )}
        </div>
      </div>
      <div className="setting">
        <div className="setting-head">
          <span className="setting-title">{t(m.kind === 'local' ? 'settings.machine.host' : 'settings.machine.target')}</span>
        </div>
        {m.kind === 'ssh' && !viewOnly && editingTarget ? (
          <>
            <div className="setting-control row-gap">
              <input
                autoFocus
                className="settings-input"
                value={targetDraft}
                aria-label={t('settings.machine.target')}
                placeholder={t('addMachine.targetPlaceholder')}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                role="combobox"
                aria-expanded={shownHosts.length > 0}
                aria-controls="settings-ssh-hosts"
                aria-autocomplete="list"
                disabled={savingTarget}
                onChange={(e) => {
                  setTargetDraft(e.target.value);
                  setTargetBad(false);
                  setListed(true);
                  setSel(-1);
                }}
                onFocus={() => setFocused(true)}
                onBlur={() => setFocused(false)}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown' && shownHosts.length) {
                    e.preventDefault();
                    setSel((sel + 1) % shownHosts.length);
                  } else if (e.key === 'ArrowUp' && shownHosts.length) {
                    e.preventDefault();
                    setSel((sel - 1 + shownHosts.length) % shownHosts.length);
                  } else if (e.key === 'Tab' && !e.shiftKey && shownHosts.length && (sel >= 0 || targetDraft.trim())) {
                    e.preventDefault();
                    pickHost(shownHosts[Math.max(sel, 0)]);
                  } else if (e.key === 'Enter' && sel >= 0 && shownHosts[sel]) {
                    e.preventDefault();
                    pickHost(shownHosts[sel]);
                  } else if (e.key === 'Enter') {
                    e.preventDefault();
                    void saveTarget();
                  } else if (e.key === 'Escape') {
                    stopEscape(e);
                    cancelEditTarget();
                  }
                }}
              />
              <button
                className="primary"
                disabled={savingTarget || !targetDraft.trim() || targetDraft.trim() === (m.target ?? '')}
                onClick={() => void saveTarget()}
              >
                {t('settings.machine.saveTarget')}
              </button>
              <button disabled={savingTarget} onClick={cancelEditTarget}>
                {t('dialog.cancel')}
              </button>
            </div>
            {shownHosts.length > 0 && (
              <div
                className="dir-suggestions ssh-hosts settings-ssh-hosts"
                id="settings-ssh-hosts"
                role="listbox"
                aria-label={t('addMachine.fromConfig')}
              >
                <div className="ssh-hosts-caption muted small">{t('addMachine.fromConfig')}</div>
                {shownHosts.map((h, i) => (
                  <div
                    key={h.alias}
                    role="option"
                    aria-selected={i === sel}
                    className={`dir-suggestion ${i === sel ? 'sel' : ''}`}
                    onMouseDown={(e) => (e.preventDefault(), pickHost(h))}
                  >
                    <Server />
                    <span className="ellipsis">{h.alias}</span>
                    {hostDetail(h) && <span className="muted small ellipsis ssh-host-detail">{hostDetail(h)}</span>}
                  </div>
                ))}
              </div>
            )}
            {targetBad && <div className="error small">{t('addMachine.badTarget')}</div>}
          </>
        ) : (
          <div className="setting-control row-gap">
            <code>{m.kind === 'local' ? (m.info?.hostname ?? m.label) : (m.target ?? m.label)}</code>
            {m.kind === 'ssh' && m.target && (
              <button
                className="icon"
                title={t('menu.copyTarget')}
                aria-label={t('menu.copyTarget')}
                onClick={() => void navigator.clipboard?.writeText(m.target!).catch(() => {})}
              >
                <CopyIcon />
              </button>
            )}
            {m.kind === 'ssh' && !viewOnly && <button onClick={startEditTarget}>{t('settings.machine.editTarget')}</button>}
            {m.platform && <span className="muted small">{m.platform}</span>}
          </div>
        )}
      </div>
      <div className="setting">
        <div className="setting-head">
          <span className="setting-title">{t('settings.machine.status')}</span>
        </div>
        <div className="setting-control row-gap">
          <span className={`mstatus ms-${m.status}`} />
          <span>{machineStatusLabel(m)}</span>
          {m.status === 'error' && m.retrying && <span className="muted small">{t('machine.retrying')}</span>}
          {!viewOnly && !m.code && m.status === 'disabled' && (
            <button onClick={() => void actions.setMachineEnabled(m.id, true)}>{t('menu.enableMachine')}</button>
          )}
          {!viewOnly && attempting && <button onClick={() => conn.stop(m.id)}>{t('sidebar.stop')}</button>}
          {!viewOnly && !m.code && m.status === 'auth_required' && m.kind === 'ssh' && sshLogin && (
            <button onClick={() => useStore.getState().openAuth(m.id)}>{t('sidebar.authenticate')}</button>
          )}
          {!viewOnly && stoppedOrFailed && (
            <>
              <button onClick={() => conn.retry(m.id)}>{t('sidebar.retry')}</button>
              <button onClick={() => void actions.setMachineEnabled(m.id, false)}>{t('menu.disableMachine')}</button>
            </>
          )}
          {!viewOnly && !m.code && m.kind === 'ssh' && m.status === 'ready' && (
            <button onClick={() => void actions.setMachineEnabled(m.id, false)}>{t('menu.disableMachine')}</button>
          )}
        </div>
        {m.status === 'connecting' && m.deploy && <DeployProgress deploy={m.deploy} />}
        {m.code && <div className="setting-desc">{machineCodeText(m.code)}</div>}
        {m.failure && <div className="setting-desc">{failureText(m.failure)}</div>}
        {m.error && <div className="setting-desc">{m.error}</div>}
      </div>
      {!m.code && (
        <>
          <h4 className="settings-group">{t('menu.troubleshooting')}</h4>
          <div className="setting">
            <div className="setting-desc">{t('settings.machine.troubleshootingDesc')}</div>
            <div className="setting-control row-gap">
              <button disabled={!usable || busy} onClick={() => void actions.terminalCore(m.id, 'restart')}>
                {t('menu.restartCore')}
              </button>
              <button disabled={!usable || busy} onClick={() => void actions.terminalCore(m.id, 'start')}>
                {t('menu.startCore')}
              </button>
              <button className="danger-text" disabled={!usable || busy} onClick={() => void actions.terminalCore(m.id, 'stop')}>
                {t('menu.stopCore')}
              </button>
            </div>
          </div>
        </>
      )}
    </section>
  );
}

/** How a value is shown: On/Off, an option's label, or the value. */
export function valueLabel(d: Pick<SettingDef, 'key' | 'type'>, v: SettingValue): string {
  if (d.type === 'bool') return t(v ? 'settings.on' : 'settings.off');
  if (d.type === 'enum') return optionLabel(d.key, String(v));
  return Array.isArray(v) ? v.join(', ') : String(v);
}

/** Shows browser Notification permission status and an explicit grant action when needed. */
function NotificationPermissionStatus({ enabled }: { enabled: boolean }) {
  const [, setTick] = useState(0);
  useEffect(() => onPermissionChange(() => setTick((n) => n + 1)), []);
  const perm = notificationPermission();
  if (perm === 'desktop' || perm === 'granted') return null;
  if (perm === 'unsupported') return <div className="setting-desc">{t('settings.notifications.permission.unavailable')}</div>;
  if (perm === 'denied') return <div className="error small">{t('settings.notifications.permission.denied')}</div>;
  if (!enabled) return null;
  return (
    <div className="setting-control">
      <button type="button" onClick={() => void requestNotifyPermission({ force: true })}>
        {t('settings.notifications.permission.allow')}
      </button>
    </div>
  );
}

export { colorKeys };
