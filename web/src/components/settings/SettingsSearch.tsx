// Settings search bar and unified search results (matching pages, plugins,
// settings rows, Full Disk Access, and keyboard shortcuts).

import { useMemo, useState, type RefObject } from 'react';
import { Search, Settings as SettingsIcon, X } from 'lucide-react';
import { fullDiskAccessAvailable, localMachine } from '../../fullDiskAccess';
import { t } from '../../i18n';
import { keysOf, useKeys } from '../../keybindings';
import { commandLabel, commandShown } from '../../keymap';
import type { MachineState } from '../../lib/machine';
import type { PluginDef } from '../../plugins/api';
import type { Section, SettingDef } from '../../settings';
import { commandMatches, KeyboardShortcuts } from '../KeyboardShortcuts';
import { fullDiskAccessMatches } from './FullDiskAccess';
import { matchesSearch, matchesText, resolveNavLabel, resolvePageLabel, shownInRows, stopEscape, type PageLabelContext } from './helpers';
import { DOMAIN_LABEL_KEYS, domainOfPage, KEYS_PAGE, pluginSettingsPage, type Page, type SettingsDomainId } from './pages';
import { PluginSwitch } from './PluginsPage';
import { SectionView } from './SectionView';

export interface SettingsSearchBarProps {
  inputRef: RefObject<HTMLInputElement | null>;
  query: string;
  current: string | undefined;
  onQueryChange: (q: string) => void;
}

/** Top search input for filtering settings, pages, plugins, and keyboard shortcuts. */
export function SettingsSearchBar({ inputRef, query, current, onQueryChange }: SettingsSearchBarProps) {
  return (
    <label className="settings-search">
      <Search />
      <input
        ref={inputRef}
        value={query}
        placeholder={current === KEYS_PAGE ? t('keys.search') : t('settings.search')}
        aria-label={t('settings.search')}
        spellCheck={false}
        onChange={(e) => onQueryChange(e.target.value)}
        onKeyDown={(e) => {
          // Escape clears the search; the tab stays (Close Tab closes it).
          if (e.key === 'Escape' && query) {
            stopEscape(e);
            onQueryChange('');
          }
        }}
      />
      {query && (
        <button className="icon" title={t('settings.clearSearch')} onClick={() => onQueryChange('')}>
          <X />
        </button>
      )}
    </label>
  );
}

export interface SettingsSearchResultsProps {
  query: string;
  pages: readonly Page[];
  sections: readonly Section[];
  allSections: readonly Section[];
  allDefs: readonly SettingDef[];
  defs: readonly SettingDef[];
  plugins: readonly PluginDef[];
  machine: MachineState | undefined;
  viewOnly: boolean;
  effectiveViewOnly: boolean;
  webAppsAvailable: boolean;
  labelCtx: PageLabelContext;
  onNavigate: (id: string, row?: string) => void;
  onOpenShortcuts: (query: string) => void;
}

/** Expanded search view showing matching pages/domains, plugins, setting
 * sections, Full Disk Access, and keyboard shortcuts. */
export function SettingsSearchResults({
  query,
  pages,
  sections,
  allSections,
  allDefs,
  defs,
  plugins,
  machine,
  viewOnly,
  effectiveViewOnly,
  webAppsAvailable,
  labelCtx,
  onNavigate,
  onOpenShortcuts,
}: SettingsSearchResultsProps) {
  const [searchPluginError, setSearchPluginError] = useState<string>();
  const keysState = useKeys();

  const matching = useMemo(() => defs.filter((d) => shownInRows(d) && matchesSearch(d, query)), [defs, query]);

  // Expanded search: matching pages/domains, plugins, and keyboard shortcuts.
  const matchingPages = useMemo(() => {
    const entries: { key: string; page: string; row?: string; label: string; domain: SettingsDomainId; keywords: string[] }[] = pages.map(
      (p) => ({
        key: p.id,
        page: p.id,
        label: resolveNavLabel(p.id, labelCtx),
        domain: domainOfPage(p),
        keywords: p.id === KEYS_PAGE ? ['shortcuts', 'keybindings'] : p.id === 'codeServer' ? ['vscode'] : [],
      }),
    );
    if (!machine && webAppsAvailable && pages.some((p) => p.id === 'browser')) {
      entries.push({
        key: 'browser:webApps',
        page: 'browser',
        row: 'webApps',
        label: `${resolvePageLabel('browser', labelCtx)} › ${t('browser.webApps.settingsTitle')}`,
        domain: 'plugins',
        keywords: ['webapps', 'web apps', 'profiles', 'browser'],
      });
    }
    return entries.filter((e) => matchesText([e.label, e.page, t(DOMAIN_LABEL_KEYS[e.domain]), ...e.keywords], query));
  }, [pages, machine, webAppsAvailable, query, labelCtx]);

  const matchingPlugins = useMemo(
    () => (!machine ? plugins.filter((p) => matchesText([t(p.title), p.description ? t(p.description) : undefined, p.id], query)) : []),
    [machine, plugins, query],
  );

  const matchingShortcutsCount = useMemo(
    () =>
      !machine
        ? keysState.commands.filter(
            (c) => commandShown(c.id) && commandMatches(commandLabel(c.id), c.id, keysOf(keysState.effective, c.id), query),
          ).length
        : 0,
    [machine, keysState.commands, keysState.effective, query],
  );

  // The Terminal page's Full Disk Access row (desktop app on macOS), found
  // by a search of the user's settings too.
  const fdaFound = !machine && fullDiskAccessAvailable() && !!localMachine() && fullDiskAccessMatches(query);

  return (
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
                onClick={() => onNavigate(entry.page, entry.row)}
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
              const target = pluginSettingsPage(p, allSections, allDefs, webAppsAvailable);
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
                      onClick={() => onNavigate(target)}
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
            <button type="button" className="link small" data-open-shortcuts="" onClick={() => onOpenShortcuts(query)}>
              {t('settings.search.openShortcuts')}
            </button>
          </div>
          <KeyboardShortcuts query={query} viewOnly={viewOnly} embedded />
        </div>
      )}
      {matchingPages.length === 0 && matchingPlugins.length === 0 && matching.length === 0 && !fdaFound && matchingShortcutsCount === 0 && (
        <p className="muted pad">{t('settings.noMatch')}</p>
      )}
    </>
  );
}
