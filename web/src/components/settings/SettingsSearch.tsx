// Settings search bar and unified search results: the pages and what they
// show besides rows (a plugin's extra, a core page's lists: trusted
// folders, biometrics, users, devices, the dependency doctor), the plugins,
// the settings' rows and keyboard shortcuts, across every page. Each result
// says where it is ("Domain › Page", "Page › Group"); those whose title
// matches come first. ⌘F in the settings tab puts the keyboard in the
// search (SettingsPage's find target).

import { useMemo, useState, type RefObject } from 'react';
import { ChevronRight, Search, Settings as SettingsIcon, X } from 'lucide-react';
import { fullDiskAccessAvailable, localMachine } from '../../fullDiskAccess';
import { t } from '../../i18n';
import { keysOf, useKeys } from '../../commands/keybindings';
import { commandLabel, commandShown } from '../../commands/keymap';
import type { MachineState } from '../../lib/machine';
import type { PluginDef } from '../../plugins/api';
import { pluginSettingsKeywords } from '../../plugins/registry';
import type { Section, SettingDef } from '../../settings';
import { IconButton } from '../../ui';
import { commandMatches, KeyboardShortcuts } from '../KeyboardShortcuts';
import { fullDiskAccessMatches } from './FullDiskAccess';
import {
  groupLabel,
  matchesSearch,
  matchesText,
  resolveNavLabel,
  resolvePageLabel,
  settingLabel,
  shownInRows,
  stopEscape,
  type PageLabelContext,
} from './helpers';
import { DOMAIN_LABEL_KEYS, itemsOfPage, KEYS_PAGE, pluginSettingsPage, SETTINGS_DOMAINS, type Page } from './pages';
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
      {query && <IconButton icon={X} label={t('settings.clearSearch')} data-clear-search="" onPress={() => onQueryChange('')} />}
    </label>
  );
}

/** A page, or something a page shows (SettingsItem), as the search finds it. */
export interface PageResult {
  key: string;
  page: string;
  row?: string;
  /** Its name, and where it is: its domain, or for an item its page. */
  label: string;
  crumb: string;
  /** Its name matches (it comes first). */
  titled: boolean;
}

/** The pages and their items a query finds, those named by it first, each
 * in the navigation's order. */
export function searchPages(
  pages: readonly Page[],
  plugins: readonly PluginDef[],
  labelCtx: PageLabelContext,
  query: string,
): PageResult[] {
  const out: (PageResult & { rank: number })[] = [];
  pages.forEach((p, rank) => {
    const label = resolveNavLabel(p.id, labelCtx);
    const domain = t(DOMAIN_LABEL_KEYS[p.domain]);
    const pluginKeywords = pluginSettingsKeywords(p.id, plugins);
    const keywords = [...(p.id === KEYS_PAGE ? ['shortcuts', 'keybindings'] : []), ...pluginKeywords];
    if (matchesText([label, p.id, domain, ...keywords], query))
      out.push({ key: p.id, page: p.id, label, crumb: domain, titled: matchesText([label], query), rank });
    for (const item of itemsOfPage(p, plugins)) {
      const name = t(item.label);
      if (matchesText([name, label, ...(item.keywords ?? [])], query))
        out.push({
          key: `${p.id}:${item.label}`,
          page: p.id,
          row: item.row,
          label: name,
          crumb: label,
          titled: matchesText([name], query),
          rank,
        });
    }
  });
  return out.sort((a, b) => Number(b.titled) - Number(a.titled) || a.rank - b.rank).map(({ rank: _, ...r }) => r);
}

/** A run of results on one page and under one group, as they are shown:
 * under "Page › Group". */
export interface RowRun {
  section: string;
  page: string;
  group?: string;
  defs: SettingDef[];
}

/** The settings a query finds, those whose title it matches first, then in
 * the navigation's order (domain, page, the page's own order), in runs of
 * one page and group. pageOf names the page a section's rows are on. */
export function searchRows(
  defs: readonly SettingDef[],
  pages: readonly Page[],
  pageOf: (section: string) => string,
  query: string,
): RowRun[] {
  const rankOf = new Map(pages.map((p) => [p.id, SETTINGS_DOMAINS.indexOf(p.domain) * 1e6 + p.order]));
  const found = defs
    .map((d, index) => ({ d, index, titled: matchesText([settingLabel(d.key)], query) }))
    .filter((x) => shownInRows(x.d) && (x.titled || matchesSearch(x.d, query)));
  const rank = (x: (typeof found)[number]) => rankOf.get(pageOf(x.d.section)) ?? Number.MAX_SAFE_INTEGER;
  found.sort((a, b) => Number(b.titled) - Number(a.titled) || rank(a) - rank(b) || a.index - b.index);
  const runs: RowRun[] = [];
  for (const { d } of found) {
    const last = runs[runs.length - 1];
    if (last && last.section === d.section && last.group === d.group) last.defs.push(d);
    else runs.push({ section: d.section, page: pageOf(d.section), group: d.group, defs: [d] });
  }
  return runs;
}

export interface SettingsSearchResultsProps {
  query: string;
  pages: readonly Page[];
  allSections: readonly Section[];
  allDefs: readonly SettingDef[];
  defs: readonly SettingDef[];
  plugins: readonly PluginDef[];
  machine: MachineState | undefined;
  viewOnly: boolean;
  effectiveViewOnly: boolean;
  labelCtx: PageLabelContext;
  onNavigate: (id: string, row?: string) => void;
  onOpenShortcuts: (query: string) => void;
}

/** Expanded search view: the pages and their items, the plugins, the
 * settings' rows under "Page › Group", Full Disk Access, and keyboard
 * shortcuts. */
export function SettingsSearchResults({
  query,
  pages,
  allSections,
  allDefs,
  defs,
  plugins,
  machine,
  viewOnly,
  effectiveViewOnly,
  labelCtx,
  onNavigate,
  onOpenShortcuts,
}: SettingsSearchResultsProps) {
  const [searchPluginError, setSearchPluginError] = useState<string>();
  const keysState = useKeys();

  // The page a section's rows are on: its own, or the core page showing it.
  const pageOfSection = useMemo(() => {
    const claimed = new Map(pages.flatMap((p) => (p.core?.sections ?? []).map((s) => [s, p.id] as const)));
    return (section: string) => claimed.get(section) ?? section;
  }, [pages]);
  const runs = useMemo(() => searchRows(defs, pages, pageOfSection, query), [defs, pages, pageOfSection, query]);
  const matchingPages = useMemo(() => searchPages(pages, plugins, labelCtx, query), [pages, plugins, labelCtx, query]);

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
  // by a search of the user's settings too: with the terminal's first run.
  const fdaFound = !machine && fullDiskAccessAvailable() && !!localMachine() && fullDiskAccessMatches(query);
  const fdaRun = runs.findIndex((r) => r.section === 'terminal');
  const shownRuns: RowRun[] = fdaFound && fdaRun < 0 ? [...runs, { section: 'terminal', page: 'terminal', defs: [] }] : runs;
  const fdaAt = fdaFound ? (fdaRun < 0 ? shownRuns.length - 1 : fdaRun) : -1;

  return (
    <>
      {matchingPages.length > 0 && (
        <section className="settings-search-group" data-search-group="pages">
          <h4 className="settings-group">{t('settings.search.pages')}</h4>
          {/* One per line, each with where it is: "Domain › Page" (a page), "Page" (what it shows). */}
          <ul className="settings-search-pages">
            {matchingPages.map((entry) => (
              <li key={entry.key}>
                <button
                  type="button"
                  className="settings-search-page"
                  data-jump-page={entry.page}
                  data-jump-row={entry.row}
                  onClick={() => onNavigate(entry.page, entry.row)}
                >
                  <span className="settings-search-path ellipsis">{entry.crumb}</span>
                  <ChevronRight aria-hidden />
                  <span className="settings-search-name ellipsis">{entry.label}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {matchingPlugins.length > 0 && (
        <section className="settings-search-group" data-search-group="plugins">
          <h4 className="settings-group">{t('settings.search.plugins')}</h4>
          {searchPluginError && <p className="error small">{searchPluginError}</p>}
          <div className="settings-search-plugins">
            {matchingPlugins.map((p) => {
              const Icon = p.icon;
              const target = pluginSettingsPage(p, allSections, allDefs);
              return (
                <div key={p.id} className="settings-search-plugin plugin-row" data-plugin={p.id}>
                  <Icon className="plugin-icon" />
                  <div className="plugin-text">
                    <div className="setting-title">{t(p.title)}</div>
                    {p.description && <div className="muted small">{t(p.description)}</div>}
                  </div>
                  {target && (
                    <IconButton
                      icon={SettingsIcon}
                      label={t('plugins.page.settings', { plugin: t(p.title) })}
                      data-plugin-settings=""
                      onPress={() => onNavigate(target)}
                    />
                  )}
                  <PluginSwitch p={p} viewOnly={viewOnly} onError={setSearchPluginError} />
                </div>
              );
            })}
          </div>
        </section>
      )}
      {shownRuns.map((r, i) => (
        <SectionView
          key={`${i}:${r.section}:${r.group ?? ''}`}
          id={r.section}
          title={resolvePageLabel(r.page, labelCtx)}
          crumb={r.group ? groupLabel(r.group) : undefined}
          // Found, an advanced row shows as any other, under its breadcrumb.
          defs={r.defs.map((d) => ({ ...d, group: undefined, advanced: undefined }))}
          heading
          machine={machine}
          viewOnly={effectiveViewOnly}
          fullDiskAccess={i === fdaAt}
          onOpenPage={() => onNavigate(r.page, r.defs.length === 1 ? r.defs[0]!.key : undefined)}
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
      {matchingPages.length === 0 && matchingPlugins.length === 0 && shownRuns.length === 0 && matchingShortcutsCount === 0 && (
        <p className="muted pad">{t('settings.noMatch')}</p>
      )}
    </>
  );
}
