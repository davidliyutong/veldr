// The settings tab's page (Workspace.tsx shows it in place of the layout's
// tab), rendered from the definitions the hub serves (/api/settings,
// settings.ts), laid out as VS Code's: a head with the search across the
// settings (⌘F in the tab), the scope selector (Me, all machines, or one
// machine's own) and the settings files in a "⋯", a list of pages
// (settings/pages.ts: the sections, the advanced ones last, and the app's
// own pages, a dot on those with settings changed) and the page's settings
// (settings/SettingRow.tsx: a control per type, a dot on settings changed
// from their default, a menu per setting). What it shows (its page, scope
// and search) is the tab's (state/store.ts settingsTab), so it outlives a
// switch to another tab. A machine's scope lists the settings it can have
// its own value of, each following the user's value until set, and the
// machine's name, address and troubleshooting. In the desktop app on macOS
// the user's Terminal page ends with Full Disk Access
// (settings/FullDiskAccess.tsx). Labels are the i18n keys settings.<key>,
// settings.<key>.desc, settings.<key>.<option> and settings.group.<id>; a
// setting without them shows its key.

import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowLeft, Copy, Ellipsis, FileJson, FolderOpen, FolderSearch } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { canOperateResource, useAccess } from '../access';
import type { MenuEntry } from '../contextMenu';
import { confirmDialog } from '../dialog';
import { SETTINGS_FIND_KEY, useFindTarget } from '../findTarget';
import { t } from '../i18n';
import { useKeys } from '../commands/keybindings';
import { FileOpenerService, serviceRegistry } from '../plugins/platform';
import { enableSetting, ensurePluginLoaded, pluginOn, PluginSettingsBoundary, usePluginList } from '../plugins/registry';
import { removeUnknownSettings, useSettings } from '../settings';
import { canOpenSettingsFile, hubMachine, openSettingsFile } from '../settingsFile';
import { useStore, type SettingsView } from '../state/store';
import { copyWithFeedback, IconButton, openMenuAt } from '../ui';
import { KeyboardShortcuts } from './KeyboardShortcuts';
import { colorKeys } from './settings/Colors';
import { DependenciesPanel } from './settings/DependenciesPanel';
import {
  formatNumber,
  machineScoped,
  matchesSearch,
  matchesText,
  problemText,
  resolvePageLabel,
  settingLabel,
  shownInRows,
  valueLabel,
} from './settings/helpers';
import { MachineSettingsOverview } from './settings/MachineSettingsOverview';
import { useRememberedScroll } from './settings/memory';
import { MACHINES_PAGE, MachinesLinks } from './settings/MachinesArea';
import { KnownHosts } from './settings/KnownHosts';
import { groupSettingsPages, KEYS_PAGE, MACHINE_PAGE, pageOf, PLUGINS_PAGE, settingsPages, useCorePages } from './settings/pages';
import { Performance } from './settings/Performance';
import { PluginHeader, PluginsPage } from './settings/PluginsPage';
import { SectionView } from './settings/SectionView';
import { SettingsSearchBar, SettingsSearchResults } from './settings/SettingsSearch';
import { SettingsScopeBar, SettingsSidebar } from './settings/SettingsSidebar';

export { colorKeys, formatNumber, machineScoped, matchesSearch, matchesText, problemText, settingLabel, valueLabel };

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
  const keysFile = useKeys((s) => s.file);
  const plugins = usePluginList((s) => s.list);
  const core = useCorePages((s) => s.list);
  const rootRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  // The search a result was opened from, offered again ("Back to results").
  const [back, setBack] = useState<string>();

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
  const pages = settingsPages({ shown: sections, all: st.sections, plugins, core, machine: !!machine });
  const navGroups = useMemo(() => groupSettingsPages(machine ? pages.filter((p) => p.id !== MACHINE_PAGE) : pages), [pages, machine]);
  const current = pages.some((p) => p.id === page) ? page : pages[0]?.id;
  const currentPage = pages.find((x) => x.id === current);
  const currentPlugin = plugins.find((p) => p.id === currentPage?.plugin);
  const currentPluginId = currentPlugin?.id;
  const CurrentExtra = currentPlugin?.settings?.section === current ? currentPlugin.settings.extra : undefined;
  const currentExtraScope = currentPlugin?.settings?.extraScope ?? (currentPlugin?.settings?.extraInMachineScope ? 'both' : 'user');
  const showCurrentExtra =
    !!CurrentExtra &&
    !!currentPlugin &&
    (machine
      ? currentExtraScope === 'both' || currentExtraScope === 'machine'
      : currentExtraScope === 'user' || currentExtraScope === 'both');
  const currentLayout = currentPlugin?.settings?.section === current ? currentPlugin.settings.layout : undefined;
  const hasCustomControls =
    currentPlugin?.settings?.section === current &&
    !!currentPlugin.settings.controls &&
    Object.keys(currentPlugin.settings.controls).length > 0;
  const currentPluginOn = currentPlugin ? pluginOn(currentPlugin, st.values, caps) : false;
  useEffect(() => {
    if (currentPluginId && currentPluginOn && (currentLayout || showCurrentExtra || hasCustomControls)) {
      void ensurePluginLoaded(currentPluginId).catch((err) => console.warn(`plugin ${currentPluginId}: failed to load`, err));
    }
  }, [currentPluginId, currentPluginOn, currentLayout, showCurrentExtra, hasCustomControls]);
  const labelCtx = useMemo(() => ({ core, plugins, allSections: st.sections }), [core, plugins, st.sections]);
  const searching = query.trim() !== '';
  const fileProblems = st.problems.filter((p) => !p.key || !st.defs.some((d) => d.key === p.key));

  const go = (id: string, row?: string) => {
    // A row asked for before is not asked for on another visit.
    setView({ query: '', page: id, row });
    // A page with pages of its own (a plugin's layout, a core page) starts over.
    setVisit((v) => v + 1);
  };
  // Each page keeps its scroll per scope (settings/memory.ts); a row asked
  // for brings itself into view instead, and search results start at the top.
  useRememberedScroll(bodyRef, `${scope}:${searching ? '?' : current}`, () => searching || !!useStore.getState().settingsTab?.view.row);
  const dualFiles = current !== KEYS_PAGE && Boolean(st.uiFile && st.file && st.uiFile !== st.file);
  // The machines that can have their own values, chosen in a searchable
  // list beside User (as VS Code's folder settings): any number fits.
  const scopeMachines = machines.filter((m) => st.defs.some((d) => machineScoped(d, m)));
  const chooseScope = (id: string) => {
    const m = machines.find((x) => x.id === id);
    const keep = !m || page === MACHINE_PAGE || st.defs.some((d) => d.section === page && machineScoped(d, m));
    setView({ machine: id || undefined, page: keep ? page : MACHINE_PAGE, row: undefined });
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
  const canAdmin = caps?.canAdmin === true;
  const [ambiguousDbs, setAmbiguousDbs] = useState<Array<{ chosen: string; others: string[] }>>([]);
  useEffect(() => {
    if (!canAdmin || typeof fetch !== 'function') {
      setAmbiguousDbs([]);
      return;
    }
    let live = true;
    void fetch('/api/backend/config', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : undefined))
      .then((data: { ambiguous_dbs?: unknown } | undefined) => {
        if (!live) return;
        const list = Array.isArray(data?.ambiguous_dbs)
          ? data.ambiguous_dbs.filter(
              (x): x is { chosen: string; others: string[] } =>
                !!x &&
                typeof x === 'object' &&
                typeof (x as { chosen?: unknown }).chosen === 'string' &&
                Array.isArray((x as { others?: unknown }).others) &&
                (x as { others: unknown[] }).others.every((o) => typeof o === 'string'),
            )
          : [];
        setAmbiguousDbs(list);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [canAdmin, visit]);

  return (
    <div className="settings-page" ref={rootRef} aria-label={t('settings.title')}>
      <div className="settings-head">
        <SettingsSearchBar inputRef={search} query={query} current={current} onQueryChange={setQuery} />
        <SettingsScopeBar scope={scope} machine={machine} scopeMachines={scopeMachines} onChooseScope={chooseScope} />
        <SettingsFilesButton
          files={
            current === KEYS_PAGE
              ? [{ file: keysFile, owner: 'ui' }]
              : dualFiles
                ? [
                    { file: st.uiFile, owner: 'ui', label: t('settings.file.ui') },
                    { file: st.file, owner: 'backend', label: t('settings.file.hub') },
                  ]
                : [{ file: st.file || st.uiFile, owner: 'all' }]
          }
        />
      </div>
      <div className="settings-main">
        <SettingsSidebar
          machine={machine}
          current={current}
          searching={searching}
          navGroups={navGroups}
          defs={defs}
          values={st.values}
          plugins={plugins}
          labelCtx={labelCtx}
          onSelectPage={(id) => {
            setBack(undefined);
            go(id);
          }}
        />
        <div className="settings-body" ref={bodyRef}>
          <div className="settings-content">
            {back && !searching && (
              <button type="button" className="link settings-back" data-settings-back="" onClick={() => setQuery(back)}>
                <ArrowLeft aria-hidden />
                {t('settings.search.back', { query: back })}
              </button>
            )}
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
            {ambiguousDbs.length > 0 && current !== KEYS_PAGE && (
              <div className="settings-problems" data-ambiguous-dbs="">
                <AlertTriangle />
                <div>
                  <div>{t('settings.ambiguousDbs.title')}</div>
                  {ambiguousDbs.map((db, i) => (
                    <div key={i} className="muted small">
                      {t('settings.ambiguousDbs.entry', { chosen: db.chosen, others: db.others.join(', ') })}
                    </div>
                  ))}
                </div>
              </div>
            )}
            {current === KEYS_PAGE && !machine ? (
              <KeyboardShortcuts query={query} viewOnly={viewOnly} />
            ) : searching ? (
              <SettingsSearchResults
                query={query}
                pages={pages}
                allSections={st.sections}
                allDefs={st.defs}
                defs={defs}
                plugins={plugins}
                machine={machine}
                viewOnly={viewOnly}
                effectiveViewOnly={effectiveViewOnly}
                labelCtx={labelCtx}
                onNavigate={(id, row) => {
                  setBack(query);
                  go(id, row);
                }}
                onOpenShortcuts={(q) => setView({ page: KEYS_PAGE, query: q })}
              />
            ) : current === MACHINE_PAGE && machine ? (
              <MachineSettingsOverview
                m={machine}
                viewOnly={effectiveViewOnly}
                onReplaced={(id) => setView({ machine: id, page: MACHINE_PAGE })}
              />
            ) : current === PLUGINS_PAGE && !machine ? (
              <PluginsPage viewOnly={viewOnly} onOpen={go} />
            ) : Core ? (
              <Suspense fallback={null}>
                <Core viewOnly={viewOnly} visit={visit} section={sectionRows} />
              </Suspense>
            ) : (
              <SectionView
                id={current}
                title={resolvePageLabel(current, labelCtx)}
                defs={defs.filter((d) => d.section === current)}
                machine={machine}
                viewOnly={effectiveViewOnly}
                fullDiskAccess={current === 'terminal' && !machine}
                layout={currentLayout}
                plugin={currentPlugin}
                visit={visit}
                onSaved={current === 'deps' ? (k) => k.startsWith('deps.') && setDepsRev((n) => n + 1) : undefined}
                header={
                  (currentPlugin && (
                    <PluginHeader
                      p={currentPlugin}
                      viewOnly={viewOnly}
                      withSwitch={!machine && !defs.some((d) => d.section === current && d.key === enableSetting(currentPlugin))}
                    />
                  )) ||
                  (current === MACHINES_PAGE && !machine && <MachinesLinks here="all" />)
                }
                footer={
                  (showCurrentExtra && CurrentExtra && currentPlugin && (
                    <PluginSettingsBoundary
                      plugin={t(currentPlugin.title)}
                      pluginId={currentPlugin.id}
                      resetKey={`extra:${current}:${machine?.id ?? ''}:${visit}`}
                    >
                      <CurrentExtra viewOnly={effectiveViewOnly} machine={machine?.id} />
                    </PluginSettingsBoundary>
                  )) ||
                  (current === 'performance' && !machine && <Performance />) ||
                  (current === MACHINES_PAGE && !machine && caps?.canAdmin === true && <KnownHosts viewOnly={viewOnly} />) ||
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
        onClick={async () => {
          if (
            !(await confirmDialog({
              title: t('settings.removeUnknownTitle'),
              message: t('settings.removeUnknownMessage'),
              confirm: t('settings.removeUnknown'),
              danger: true,
            }))
          )
            return;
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

/** The settings files (settings.json, the UI's and the hub's when they
 * differ, keybindings.json on the keyboard shortcuts' page) in the head's
 * "⋯": each opens in an editor on the hub's own machine, where it is, shows
 * in the explorer and the system's file manager there, or gives its path
 * (a hub on Windows, view only, a UI file of this computer while on a
 * remote hub). */
function SettingsFilesButton({ files }: { files: { file: string; owner: 'ui' | 'backend' | 'all'; label?: string }[] }) {
  const shown = files.filter((f) => f.file);
  if (!shown.length) return null;
  const entries = (): MenuEntry[] =>
    shown.length === 1
      ? settingsFileMenu(shown[0]!.file, shown[0]!.owner, true)
      : shown.map((f) => ({ label: f.label ?? fileName(f.file), icon: <FileJson />, submenu: settingsFileMenu(f.file, f.owner, true) }));
  return (
    <IconButton
      icon={Ellipsis}
      label={t('settings.files')}
      hasPopup="menu"
      data-settings-files=""
      onPress={(e) => openMenuAt(e.currentTarget, entries())}
    />
  );
}

const fileName = (file: string) => file.split(/[\\/]/).pop() ?? file;

/** What a settings file's menu offers: open it (named, "Open settings.json",
 * when the menu is not the file's own), show it in the explorer and the
 * system's file manager (the hub's own machine, where it is), copy its
 * path. A UI file of this computer while on a remote hub is not on any
 * machine of the hub: only its path. */
export function settingsFileMenu(file: string, owner: 'ui' | 'backend' | 'all', named = false): MenuEntry[] {
  const onHub = canOpenSettingsFile(owner);
  const m = onHub ? hubMachine() : undefined;
  const opener = m ? serviceRegistry.peek(FileOpenerService) : undefined;
  if (m) opener?.loadRevealable(m);
  const finder = m ? useStore.getState().machines[m]?.info?.os === 'darwin' : false;
  return [
    ...(onHub
      ? [
          {
            label: named ? t('settings.fileMenu.openFile', { file: fileName(file) }) : t('settings.fileMenu.open'),
            icon: <FileJson />,
            run: () => void openSettingsFile(file, owner),
          },
        ]
      : []),
    ...(m && opener
      ? [
          { label: t('settings.fileMenu.explorer'), icon: <FolderSearch />, run: () => opener.revealInExplorer(m, file) },
          ...(opener.useRevealable.getState()[m]
            ? [
                {
                  label: t(finder ? 'settings.fileMenu.finder' : 'settings.fileMenu.fileManager'),
                  icon: <FolderOpen />,
                  run: () => void opener.revealInSystem(m, file),
                },
              ]
            : []),
        ]
      : []),
    { label: t('menu.copyPath'), icon: <Copy />, run: () => void copyWithFeedback(file) },
  ];
}
