// The pages of the settings tab's navigation (SettingsPage.tsx), in the
// domains the hub's sections name (Section.domain, backend
// settings/define.ts DOMAINS: General & Appearance, Terminal, AI & Agents,
// Plugins & Tools, Remote Access & Security, System & Maintenance), each
// page at its order there: a section's page where its section says, a
// core page where it says itself (registerCorePage), the keyboard
// shortcuts in General & Appearance. A core page is the app's own page
// (not a section's rows nor a plugin's): registerCorePage adds one, which
// SettingsPage shows when it is chosen. What a page shows besides rows (a
// plugin's extra, a core page's lists) names its items for the search
// (SettingsItem).

import type { ComponentType, ReactNode } from 'react';
import { create } from 'zustand';
import { builtinSectionPlacement, SETTINGS_DOMAINS, type Section, type SettingDef, type SettingsDomainId } from '../../settings';
import type { SettingsView } from '../../state/store';
import type { PluginDef, SettingControlProps, SettingsItem } from '../../plugins/api';
import { pluginHasSettingsPage, pluginSection, resolvePluginSettingsAlias, sectionPlugin } from '../../plugins/registry';

export { SETTINGS_DOMAINS, type SettingsDomainId, type SettingsItem };

export const KEYS_PAGE = 'keys';
export const MACHINE_PAGE = 'machine';
/** The plugins and their switches (the section of plugins.<id>.enabled). */
export const PLUGINS_PAGE = 'plugins';
/** The page the user's settings open at. */
export const FIRST_PAGE = 'appearance';

/** Where the keyboard shortcuts are: after Panes and Tabs (20), before
 * Notifications (50). */
const KEYS_PLACEMENT = { domain: 'general', order: 30 } as const;

export const DOMAIN_LABEL_KEYS: Record<SettingsDomainId, `settings.domain.${SettingsDomainId}`> = {
  general: 'settings.domain.general',
  terminal: 'settings.domain.terminal',
  ai: 'settings.domain.ai',
  plugins: 'settings.domain.plugins',
  remote: 'settings.domain.remote',
  system: 'settings.domain.system',
};

export interface DomainGroup {
  id: SettingsDomainId;
  labelKey: `settings.domain.${SettingsDomainId}`;
  pages: Page[];
}

/** Canonicalizes legacy or shorthand page IDs so deep links never break. */
export function resolveSettingsPage(page: string | undefined): string | undefined {
  if (!page) return page;
  const pluginAlias = resolvePluginSettingsAlias(page);
  if (pluginAlias) return pluginAlias;
  switch (page) {
    case 'webapps':
    case 'webApps':
      return 'browser';
    case 'providers':
      return 'aiproviders';
    case 'vscode':
      return 'codeServer';
    default:
      return page;
  }
}

/** The page a view shows: the one asked for (with legacy aliases resolved),
 * else a machine's overview in its scope and the first page in the user's. */
export const pageOf = (view: SettingsView) => resolveSettingsPage(view.page) ?? (view.machine ? MACHINE_PAGE : FIRST_PAGE);

/** What a core page is given. */
export interface CorePageProps {
  viewOnly: boolean;
  /** How often the page was chosen in the navigation: a page with pages of
   * its own starts over when it changes. */
  visit: number;
  /** The rows of one of the hub's sections, as that section's page shows them. */
  section(id: string): ReactNode;
}

/** A top-level page of the app's own, in the user's scope. */
export interface CorePage {
  id: string;
  /** Its domain (absent: the domain of the first section it shows, else
   * general). */
  domain?: SettingsDomainId;
  /** Its place among the pages of its domain (Section.order). */
  order: number;
  /** Its name in the navigation and its title. */
  label(): string;
  component: ComponentType<CorePageProps>;
  /** The hub's sections it shows itself (with `section`), which the
   * navigation leaves out. */
  sections?: readonly string[];
  /** Optional dynamic visibility predicate (defaults to true). */
  visible?(): boolean;
  /** What it shows, for the search. */
  items?: readonly SettingsItem[];
}

/** The core pages registered, in the order of registration. */
export const useCorePages = create<{ list: readonly CorePage[] }>(() => ({ list: [] }));

/** Adds a core page (one of the same id is replaced); returns a function
 * that removes it. */
export function registerCorePage(page: CorePage): () => void {
  useCorePages.setState((s) => ({ list: [...s.list.filter((p) => p.id !== page.id), page] }));
  return () => useCorePages.setState((s) => ({ list: s.list.filter((p) => p !== page) }));
}

/** A control of the app's own for settings it matches, wherever they are
 * shown (a page's rows, the search's): the AI purposes' picker. */
export interface CoreControl {
  matches(key: string): boolean;
  component: ComponentType<SettingControlProps>;
}

export const useCoreControls = create<{ list: readonly CoreControl[] }>(() => ({ list: [] }));

/** Adds a core control; returns a function that removes it. */
export function registerCoreControl(c: CoreControl): () => void {
  useCoreControls.setState((s) => ({ list: [...s.list, c] }));
  return () => useCoreControls.setState((s) => ({ list: s.list.filter((x) => x !== c) }));
}

/** What the app's own parts of sections' pages show (the dependencies'
 * doctor), by page, for the search. */
export const usePageItems = create<{ byPage: Readonly<Record<string, readonly SettingsItem[]>> }>(() => ({ byPage: {} }));

/** Says what the app's own part of a section's page shows. */
export function registerPageItems(page: string, items: readonly SettingsItem[]): void {
  usePageItems.setState((s) => ({ byPage: { ...s.byPage, [page]: [...(s.byPage[page] ?? []), ...items] } }));
}

/** What a page shows besides its rows, as the search finds it: a core
 * page's items, its plugin's (PluginSettingsDef.items), the app's own. */
export function itemsOfPage(page: Page, plugins: readonly PluginDef[]): SettingsItem[] {
  const plugin = page.plugin ? plugins.find((p) => p.id === page.plugin)?.settings : undefined;
  const all = [
    ...(page.core?.items ?? []),
    ...(plugin?.section === page.id ? (plugin.items ?? []) : []),
    ...(usePageItems.getState().byPage[page.id] ?? []),
  ];
  return all.filter((i) => i.visible?.() ?? true);
}

/** A page of the navigation: a section, a core page, or one of its own,
 * in its domain at its order. */
export interface Page {
  id: string;
  domain: SettingsDomainId;
  order: number;
  /** The plugin whose settings it has. */
  plugin?: string;
  /** The core page it is. */
  core?: CorePage;
}

/** Where a section's page is: where the hub says (Section.domain), else
 * where the build's registry says (a section the hub does not have: a
 * plugin's page for its extra alone), else among the plugins for a
 * plugin's page and in General otherwise, last. */
function placement(id: string, sections: readonly Section[], plugin?: string): { domain: SettingsDomainId; order: number } {
  const s = sections.find((x) => x.id === id);
  if (s?.domain) return { domain: s.domain, order: s.order };
  const built = builtinSectionPlacement[id];
  if (built) return built;
  return { domain: plugin || s?.plugin ? 'plugins' : 'general', order: s?.order ?? Number.MAX_SAFE_INTEGER };
}

/** The domain of a section's page (placement). */
export const sectionDomain = (id: string, sections: readonly Section[], plugin?: string): SettingsDomainId =>
  placement(id, sections, plugin).domain;

/** A section's page in its place. */
function sectionPage(id: string, sections: readonly Section[], plugin?: string): Page {
  return { id, ...placement(id, sections, plugin), ...(plugin ? { plugin } : {}) };
}

/** A core page in its place: where it says, else where its first section is. */
function corePage(p: CorePage, sections: readonly Section[]): Page {
  const first = p.sections?.[0];
  return { id: p.id, domain: p.domain ?? (first ? sectionDomain(first, sections) : 'general'), order: p.order, core: p };
}

/** Groups pages into their domains in the domains' order, omitting empty
 * ones, each domain's pages by order (in their given order where equal). */
export function groupSettingsPages(pages: readonly Page[]): DomainGroup[] {
  const groups: DomainGroup[] = [];
  for (const id of SETTINGS_DOMAINS) {
    const list = pages
      .map((page, index) => ({ page, index }))
      .filter((x) => x.page.domain === id)
      .sort((a, b) => a.page.order - b.page.order || a.index - b.index)
      .map((x) => x.page);
    if (list.length) groups.push({ id, labelKey: DOMAIN_LABEL_KEYS[id], pages: list });
  }
  return groups;
}

/** Resolves which plugin owns a settings section: checks explicit Section.plugin
 * and PluginDef.settings.section first, then matches a plugin whose id equals
 * the section id (e.g. `gui`, whose backend section omits `plugin: 'gui'`). */
export function sectionOwnerPlugin(sectionId: string, all: readonly Section[], plugins: readonly PluginDef[]): string | undefined {
  return sectionPlugin(sectionId, all) ?? plugins.find((p) => p.id === sectionId)?.id;
}

/** Resolves the settings section ID for a plugin, falling back to a section
 * whose id equals `p.id` (e.g. `gui`) so plugins with machine-scoped or
 * unlinked sections still resolve their settings page cleanly. */
export function pluginSettingsSection(
  p: Pick<PluginDef, 'id' | 'settings'>,
  sections: readonly Section[],
  defs: readonly SettingDef[] = [],
): string | undefined {
  const direct = pluginSection(p as PluginDef, sections);
  if (direct) return direct;
  if (sections.some((s) => s.id === p.id) || defs.some((d) => d.section === p.id)) return p.id;
  return undefined;
}

/** Whether a plugin's settings extra renders in user scope (and therefore warrants
 * a user-scope settings page even when the hub exposes no settings defs for it). */
function hasUserScopeExtra(p: Pick<PluginDef, 'settings'>): boolean {
  if (!p.settings?.extra) return false;
  const scope = p.settings.extraScope ?? (p.settings.extraInMachineScope ? 'both' : 'user');
  return scope !== 'machine';
}

/** Returns the settings page ID a plugin opens from PluginsPage, or undefined
 * when the plugin has neither settings definitions nor an extra settings UI. */
export function pluginSettingsPage(
  p: Pick<PluginDef, 'id' | 'settings'>,
  sections: readonly Section[],
  defs: readonly SettingDef[],
  webAppsAvailable = false,
): string | undefined {
  const section = pluginSettingsSection(p, sections, defs);
  if (!section) return undefined;
  if (
    defs.some((d) => d.section === section) ||
    hasUserScopeExtra(p) ||
    pluginHasSettingsPage(p) ||
    (p.id === 'browser' && webAppsAvailable)
  ) {
    return section;
  }
  return undefined;
}

/** The pages of plugins' settings: their sections with settings shown, and
 * (with user-scope extra or hasPage, in the user's scope) the pages a plugin
 * names for its extra/layout alone. */
function pluginPages(
  shown: readonly Section[],
  all: readonly Section[],
  plugins: readonly PluginDef[],
  user: boolean,
  webApps: boolean,
): Page[] {
  const out: Page[] = [];
  for (const s of shown) {
    const plugin = sectionOwnerPlugin(s.id, all, plugins);
    if (plugin) out.push(sectionPage(s.id, all, plugin));
  }
  if (user) {
    for (const p of plugins) {
      const id = p.settings?.section;
      const keep = !!id && (hasUserScopeExtra(p) || pluginHasSettingsPage(p) || (p.id === 'browser' && webApps));
      if (keep && !out.some((x) => x.id === id)) out.push(sectionPage(id, all, p.id));
    }
  }
  return out;
}

/** The plugins and their switches: where the hub's section of the
 * switches is, else first of Plugins & Tools. */
const pluginsPage = (all: readonly Section[]): Page =>
  all.some((s) => s.id === PLUGINS_PAGE) ? sectionPage(PLUGINS_PAGE, all) : { id: PLUGINS_PAGE, domain: 'plugins', order: 0 };

/** The navigation's pages of a scope, in their domains' order (a machine's
 * overview first in its scope). shown: the sections with settings shown in
 * it; all: every section the hub has; machine: a machine's scope; webApps:
 * whether desktop Web Apps settings are available. */
export function settingsPages(o: {
  shown: readonly Section[];
  all: readonly Section[];
  plugins: readonly PluginDef[];
  core: readonly CorePage[];
  machine: boolean;
  webApps?: boolean;
}): Page[] {
  const core = o.machine ? [] : o.core.filter((p) => p.visible?.() ?? true);
  const claimed = new Set(core.flatMap((p) => p.sections ?? []));
  const shown = o.shown.filter((s) => !claimed.has(s.id));
  const own = (s: Section) => s.id !== PLUGINS_PAGE && !sectionOwnerPlugin(s.id, o.all, o.plugins);
  const raw: Page[] = [
    ...shown.filter(own).map((s) => sectionPage(s.id, o.all)),
    ...core.map((p) => corePage(p, o.all)),
    ...(o.machine ? [] : [pluginsPage(o.all), { id: KEYS_PAGE, ...KEYS_PLACEMENT }]),
    ...pluginPages(shown, o.all, o.plugins, !o.machine, o.webApps ?? false),
  ];
  const grouped = groupSettingsPages(raw).flatMap((g) => g.pages);
  return o.machine ? [{ id: MACHINE_PAGE, domain: 'general', order: 0 }, ...grouped] : grouped;
}
