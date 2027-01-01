// The tab owns scope, destination and search across workspace changes.

import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowLeft, Copy, Ellipsis, FileJson, FolderOpen, FolderSearch } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import type { MenuEntry } from '@workspace/ui/contextMenu';
import { confirmDialog } from '@workspace/ui/dialogState';
import { SETTINGS_FIND_KEY, useFindTarget } from '../workbench/findTarget';
import { t } from '../i18n';
import { useKeys } from '../commands/keybindings';
import { FileOpenerService, serviceRegistry } from '../plugin-host/platform';
import { enableSetting, pluginEnabled, PluginSettingsBoundary, useEnabledPlugins, usePluginList } from '../plugin-host/registry';
import { captureWrite } from '../state/writeContext';
import { machineScoped, removeUnknownSettings, useSettings, type SettingProblem } from '../core/settings';
import { canOpenSettingsFile, hubMachine, openSettingsFile } from '../actions/settingsFile';
import type { MachineState } from '../lib/machine';
import { lastSettingsView, useStore, type SettingsView } from '../state/store';
import { ErrorState, copyWithFeedback, IconButton, openMenuAt } from '@workspace/ui';
import { KeyboardShortcuts } from './KeyboardShortcuts';
import { colorKeys } from './settings/Colors';
import {
  formatNumber,
  matchesSearch,
  matchesText,
  problemText,
  resolvePageLabel,
  settingLabel,
  shownInRowsFor,
  valueLabel,
} from './settings/helpers';
import { useRememberedScroll } from './settings/memory';
import {
  groupSettingsPages,
  KEYS_PAGE,
  MACHINE_PAGE,
  pageOf,
  PLUGINS_PAGE,
  MARKET_PAGE,
  settingsExtra,
  settingsNavigation,
  settingsPages,
  useCorePages,
  useSectionExtensions,
} from '../plugin-host/settingsCatalog';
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
  const machines = useStore(useShallow((s) => s.order.map((id) => s.machines[id]).filter(Boolean)));
  const page = pageOf(view);
  const query = view.query ?? '';
  const setQuery = (q: string) => setView({ query: q });
  const [visit, setVisit] = useState(0);
  const [footerRev, setFooterRev] = useState(0);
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

  // Never expose global writes while a machine target is unresolved.
  const machine = view.machine ? machines.find((m) => m.id === view.machine) : undefined;
  const scope = view.machine ?? '';
  const rows = useMemo(() => st.defs.filter((d) => shownInRowsFor(d, plugins) || d.key.startsWith('terminal.colors.')), [st.defs, plugins]);
  const catalogFor = (target?: MachineState) => {
    const defs = target ? rows.filter((d) => machineScoped(d, target)) : rows;
    const shown = st.sections.filter((s) => defs.some((d) => d.section === s.id && shownInRowsFor(d, plugins)));
    const routes = settingsPages({ shown, all: st.sections, plugins, core, machine: target });
    return { defs, routes };
  };
  const { defs, routes } = catalogFor(machine);
  // Suspended plugins still need their settings boundary to offer recovery.
  const active = useEnabledPlugins(scope);
  const { pages, hidden } = settingsNavigation(routes, active);
  const navGroups = useMemo(() => groupSettingsPages(machine ? pages.filter((p) => p.id !== MACHINE_PAGE) : pages), [pages, machine]);
  const current = routes.some((p) => p.id === page) ? page : pages[0]?.id;
  const extension = useSectionExtensions((s) => (current && (!machine || current === MACHINE_PAGE) ? s.get(current) : undefined));
  const Footer = extension?.footer;
  const Header = extension?.header;
  const Overview = extension?.overview;
  const currentPage = routes.find((x) => x.id === current);
  const currentPlugin = plugins.find((p) => p.id === currentPage?.plugin);
  const contribution =
    currentPlugin && currentPlugin.settings?.section === current && active.includes(currentPlugin) ? currentPlugin.settings : undefined;
  const CurrentExtra = settingsExtra(contribution, machine);
  const currentLayout = contribution?.layout;
  const labelCtx = useMemo(() => ({ core, plugins, allSections: st.sections }), [core, plugins, st.sections]);
  const searching = query.trim() !== '';
  const fileProblems = st.problems.filter((p) => p.code === 'unknown' || !p.key || !st.defs.some((d) => d.key === p.key));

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
  const scopeMachines = machines.filter(
    (m) =>
      st.defs.some((d) => machineScoped(d, m)) || plugins.some((p) => settingsExtra(p.settings, m) && pluginEnabled(p, st.values, m.id)),
  );
  const chooseScope = (id: string) => {
    const target = machines.find((m) => m.id === id);
    if (id && !target) return;
    const { routes } = catalogFor(target);
    const fallback = target ? MACHINE_PAGE : pageOf(lastSettingsView());
    const next = routes.find((p) => p.id === current) ?? routes.find((p) => p.id === fallback);
    setBack(undefined);
    setView({ machine: target?.id, page: next?.id, row: undefined, query: undefined });
  };
  /** The rows of a section, as its page shows them. */
  const sectionRows = (id: string) => <SectionView id={id} defs={defs.filter((d) => d.section === id)} heading machine={machine} />;
  const Core = currentPage?.core?.component;
  const [ambiguousDbs, setAmbiguousDbs] = useState<Array<{ chosen: string; others: string[] }>>([]);
  useEffect(() => {
    if (typeof fetch !== 'function') {
      setAmbiguousDbs([]);
      return;
    }
    const request = new AbortController();
    void fetch('/api/backend/config', { cache: 'no-store', signal: request.signal })
      .then((r) => (r.ok ? r.json() : undefined))
      .then((data: { ambiguous_dbs?: unknown } | undefined) => {
        if (request.signal.aborted) return;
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
    return () => request.abort();
  }, [visit]);

  if (view.machine && !machine)
    return (
      <ErrorState retryLabel={t('settings.scope.user')} onRetry={() => useStore.getState().openSettings('global')}>
        {t('settings.scope.unavailable', { machine: view.machine })}
      </ErrorState>
    );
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
          current={current && hidden.has(current) ? (machine ? MACHINE_PAGE : PLUGINS_PAGE) : current}
          searching={searching}
          navGroups={navGroups}
          defs={defs}
          values={st.values}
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
                  {fileProblems.some((p) => p.code === 'unknown') && <RemoveUnknown problems={fileProblems} />}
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
              <KeyboardShortcuts query={query} />
            ) : searching ? (
              <SettingsSearchResults
                query={query}
                pages={pages}
                allSections={st.sections}
                allDefs={st.defs}
                defs={defs.filter((d) => !hidden.has(d.section))}
                plugins={plugins}
                machine={machine}
                labelCtx={labelCtx}
                onNavigate={(id, row) => {
                  setBack(query);
                  go(id, row);
                }}
                onOpenShortcuts={(q) => setView({ page: KEYS_PAGE, query: q })}
              />
            ) : current === MACHINE_PAGE && machine && Overview ? (
              <Suspense fallback={null}>
                <Overview m={machine} onReplaced={(id) => setView({ machine: id, page: MACHINE_PAGE })} />
              </Suspense>
            ) : (current === PLUGINS_PAGE || current === MARKET_PAGE) && !machine ? (
              <PluginsPage market={current === MARKET_PAGE} onOpen={go} />
            ) : Core ? (
              <Suspense fallback={null}>
                <Core visit={visit} section={sectionRows} />
              </Suspense>
            ) : (
              <SectionView
                key={JSON.stringify([scope, current])}
                id={current}
                title={resolvePageLabel(current, labelCtx)}
                defs={defs.filter((d) => d.section === current)}
                machine={machine}
                layout={currentLayout}
                plugin={currentPlugin}
                visit={visit}
                onSaved={extension?.refreshOnSave ? (k) => extension.refreshOnSave?.(k) && setFooterRev((n) => n + 1) : undefined}
                header={
                  (currentPlugin && (
                    <PluginHeader
                      p={currentPlugin}
                      machine={machine?.id}
                      withSwitch={!machine && !defs.some((d) => d.section === current && d.key === enableSetting(currentPlugin))}
                    />
                  )) ||
                  (Header && (
                    <Suspense fallback={null}>
                      <Header />
                    </Suspense>
                  ))
                }
                footer={
                  (CurrentExtra && currentPlugin && (
                    <PluginSettingsBoundary
                      plugin={t(currentPlugin.title)}
                      pluginId={currentPlugin.id}
                      resetKey={`extra:${current}:${machine?.id ?? ''}:${visit}`}
                    >
                      <CurrentExtra machine={machine?.id} />
                    </PluginSettingsBoundary>
                  )) ||
                  (Footer && (
                    <Suspense fallback={null}>
                      <Footer key={footerRev} machine={machine?.id} />
                    </Suspense>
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
function RemoveUnknown({ problems }: { problems: readonly SettingProblem[] }) {
  const [state, setState] = useState<'idle' | 'saving' | { error: string }>('idle');
  const dialog = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => dialog.current?.abort(), []);
  const remove = async () => {
    const permitted = captureWrite();
    const request = new AbortController();
    dialog.current = request;
    const confirmed = await confirmDialog(
      {
        title: t('settings.removeUnknownTitle'),
        message: t('settings.removeUnknownMessage'),
        confirm: t('settings.removeUnknown'),
        danger: true,
      },
      request.signal,
    );
    if (!confirmed || request.signal.aborted || !permitted()) return;
    setState('saving');
    const error = await removeUnknownSettings(problems);
    setState(error ? { error } : 'idle');
  };
  return (
    <div className="settings-problems-actions">
      <button type="button" className="sm" disabled={state === 'saving'} onClick={remove}>
        {t('settings.removeUnknown')}
      </button>
      {typeof state === 'object' && <span className="error small">{state.error}</span>}
    </div>
  );
}

/** The settings files (settings.json, the UI's and the hub's when they
 * differ, keybindings.json on the keyboard shortcuts' page) in the head's
 * "⋯": each opens in an editor on the hub's own machine, where it is, shows
 * in the explorer and the system's file manager there, or gives its path
 * (a hub on Windows, a UI file of this computer while on a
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
