// Keep routes available for deep links and management even when a plugin is inactive.

import { domainOf } from '@workspace/hub-contract/settings';
import type { ComponentType, ReactNode } from 'react';
import { residentRegistry, type ResidentPlan } from '../core/residentRegistry';
import { create } from 'zustand';
import {
  machineScoped,
  builtinSectionPlacement,
  SETTINGS_DOMAINS,
  type Section,
  type SettingDef,
  type SettingsDomainId,
} from '../core/settings';
import type { MachineState } from '../lib/machine';
import type { SettingsView } from '../state/store';
import type { PluginDef, SettingControlProps, SettingsItem } from './api';
import { pluginHasSettingsPage, pluginSection, resolvePluginSettingsAlias, sectionPlugin } from './registry';

export { SETTINGS_DOMAINS, type SettingsDomainId, type SettingsItem };

export const HUBS_PAGE = 'hubs';
export const KEYS_PAGE = 'keys';
export const MACHINE_PAGE = 'machine';
/** The plugins and their switches (the section of plugins.<id>.enabled). */
export const PLUGINS_PAGE = 'plugins';
export const MARKET_PAGE = 'plugin-market';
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
  return useCorePages.getState().list.find((p) => p.aliases?.includes(page))?.id ?? page;
}

/** The page a view shows: the one asked for (with legacy aliases resolved),
 * else a machine's overview in its scope and the first page in the user's. */
export const pageOf = (view: SettingsView) => resolveSettingsPage(view.page) ?? (view.machine ? MACHINE_PAGE : FIRST_PAGE);

/** What a core page is given. */
export interface CorePageProps {
  /** How often the page was chosen in the navigation: a page with pages of
   * its own starts over when it changes. */
  visit: number;
  /** The rows of one of the hub's sections, as that section's page shows them. */
  section(id: string): ReactNode;
}

/** A top-level page of the app's own, in the user's scope. */
export interface CorePage {
  id: string;
  aliases?: readonly string[];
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

// A fresh entry owns each registration, even when a module republishes
// exactly the same descriptor. Replacing it preserves navigation priority.
function settingsRegistry<T extends { id: string }>(name: string, aliases?: (value: T) => readonly string[] | undefined) {
  const store = create<{ list: readonly T[] }>(() => ({ list: [] }));
  const pages = residentRegistry<T>(name, (values) => store.setState({ list: [...values.values()] }));
  const register = (plan: ResidentPlan, value: T) => pages.register(plan, value.id, { ...value }, aliases?.(value));
  return { store, register, reserve: pages.reserve };
}

const pages = settingsRegistry<CorePage>('settings page', (page) => [
  ...(page.aliases ?? []),
  ...(page.sections ?? []).filter((id) => id !== page.id),
]);
export const { store: useCorePages, register: registerCorePage } = pages;

// The navigation and deep links share one namespace, including pages
// supplied by the shell before any optional implementation is loaded.
export function reserveSettingsPages(plan: ResidentPlan, plugins: readonly Pick<PluginDef, 'settings'>[]) {
  pages.reserve(plan, [KEYS_PAGE, PLUGINS_PAGE, MARKET_PAGE]);
  for (const { settings } of plugins) {
    if (settings) pages.reserve(plan, [settings.section, ...(settings.aliases ?? [])]);
  }
}

/** A control of the app's own for settings it matches, wherever they are
 * shown (a page's rows, the search's): the AI purposes' picker. */
export interface CoreControl {
  id: string;
  matches(key: string): boolean;
  component: ComponentType<SettingControlProps>;
}

export const { store: useCoreControls, register: registerCoreControl } = settingsRegistry<CoreControl>('settings control');

interface SectionExtension {
  row?: {
    component: ComponentType;
    matches(query: string): boolean;
  };
  header?: ComponentType;
  overview?: ComponentType<{ m: import('../lib/machine').MachineState; onReplaced: (id: string) => void }>;
  footer?: ComponentType<{ machine?: string }>;
  items?: readonly SettingsItem[];
  refreshOnSave?: (key: string) => boolean;
}
export const useSectionExtensions = create<ReadonlyMap<string, SectionExtension>>(() => new Map());
const extensions = residentRegistry<SectionExtension>('section extension', (values) => useSectionExtensions.setState(values, true));
export function registerSectionExtension(plan: ResidentPlan, id: string, extension: SectionExtension) {
  return extensions.register(plan, id, { ...extension });
}

/** What a page shows besides its rows, as the search finds it: a core
 * page's items, its plugin's (PluginSettingsDef.items), the app's own. */
export function itemsOfPage(page: Page, plugins: readonly PluginDef[], extensions = useSectionExtensions.getState()): SettingsItem[] {
  const plugin = page.plugin ? plugins.find((p) => p.id === page.plugin)?.settings : undefined;
  const all = [
    ...(page.core?.items ?? []),
    ...(plugin?.section === page.id ? (plugin.items ?? []) : []),
    ...(extensions.get(page.id)?.items ?? []),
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
  return { domain: domainOf({ plugin: plugin ?? s?.plugin }), order: s?.order ?? Number.MAX_SAFE_INTEGER };
}

/** The domain of a section's page (placement). */
export const sectionDomain = (id: string, sections: readonly Section[], plugin?: string): SettingsDomainId =>
  placement(id, sections, plugin).domain;

/** A section's page in its place. */
function sectionPage(id: string, sections: readonly Section[], plugin?: string): Page {
  return { id, ...placement(id, sections, plugin), ...(plugin ? { plugin, domain: 'plugins' as const } : {}) };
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
    const list = pages.filter((p) => p.domain === id).sort((a, b) => a.order - b.order);
    if (list.length) groups.push({ id, labelKey: DOMAIN_LABEL_KEYS[id], pages: list });
  }
  return groups;
}

/** Resolves which plugin owns a settings section: checks explicit Section.plugin
 * and PluginDef.settings.section first, then matches a plugin whose id equals
 * the section id (e.g. `gui`, whose backend section omits `plugin: 'gui'`). */
export function sectionOwnerPlugin(sectionId: string, all: readonly Section[], plugins: readonly PluginDef[]): string | undefined {
  return sectionPlugin(sectionId, all, plugins) ?? plugins.find((p) => p.id === sectionId)?.id;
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

type MachineScope = Pick<MachineState, 'kind'>;

export function settingsExtra(settings: PluginDef['settings'], machine?: MachineScope) {
  const scope = settings?.extraScope ?? 'user';
  if (scope === 'both') return settings?.extra;
  if (scope === 'user') return machine ? undefined : settings?.extra;
  return machine && machineScoped({ scope }, machine) ? settings?.extra : undefined;
}

/** Returns the settings page ID a plugin opens from PluginsPage, or undefined
 * when the plugin has neither settings definitions nor an extra settings UI. */
export function pluginSettingsPage(
  p: Pick<PluginDef, 'id' | 'settings'>,
  sections: readonly Section[],
  defs: readonly SettingDef[],
): string | undefined {
  const section = pluginSettingsSection(p, sections, defs);
  if (!section) return undefined;
  if (defs.some((d) => d.section === section) || settingsExtra(p.settings) || pluginHasSettingsPage(p)) {
    return section;
  }
  return undefined;
}

// A scoped extra can be the entire page, even when the hub has no rows.
function pluginPages(shown: readonly Section[], all: readonly Section[], plugins: readonly PluginDef[], machine?: MachineScope): Page[] {
  const out: Page[] = [];
  for (const s of shown) {
    const plugin = sectionOwnerPlugin(s.id, all, plugins);
    if (plugin) out.push(sectionPage(s.id, all, plugin));
  }
  for (const p of plugins) {
    const id = p.settings?.section;
    if (!id || out.some((x) => x.id === id)) continue;
    if (settingsExtra(p.settings, machine) || (!machine && pluginHasSettingsPage(p))) out.push(sectionPage(id, all, p.id));
  }
  return out;
}

export function settingsNavigation(routes: readonly Page[], active: readonly PluginDef[]) {
  const ids = new Set(active.map((p) => p.id));
  const pages: Page[] = [];
  const hidden = new Set<string>();
  for (const page of routes) {
    if (page.plugin && !ids.has(page.plugin)) hidden.add(page.id);
    else pages.push(page);
  }
  return { pages, hidden };
}

/** The navigation's pages of a scope, in their domains' order (a machine's
 * overview first in its scope). shown: the sections with settings shown in
 * it; all: every section the hub has; machine: a machine's scope. */
export function settingsPages(o: {
  shown: readonly Section[];
  all: readonly Section[];
  plugins: readonly PluginDef[];
  core: readonly CorePage[];
  machine?: MachineScope;
}): Page[] {
  const core = o.machine ? [] : o.core.filter((p) => p.visible?.() ?? true);
  const claimed = new Set(core.flatMap((p) => p.sections ?? []));
  const shown = o.shown.filter((s) => !claimed.has(s.id));
  const own = (s: Section) => s.id !== PLUGINS_PAGE && s.id !== MARKET_PAGE && !sectionOwnerPlugin(s.id, o.all, o.plugins);
  const raw: Page[] = [
    ...shown.filter(own).map((s) => sectionPage(s.id, o.all)),
    ...core.map((p) => corePage(p, o.all)),
    ...(o.machine
      ? []
      : [
          { id: PLUGINS_PAGE, domain: 'plugins' as const, order: -2 },
          { id: MARKET_PAGE, domain: 'plugins' as const, order: -1 },
          { id: KEYS_PAGE, ...KEYS_PLACEMENT },
        ]),
    ...pluginPages(shown, o.all, o.plugins, o.machine),
  ];
  const grouped = groupSettingsPages(raw).flatMap((g) => g.pages);
  return o.machine ? [{ id: MACHINE_PAGE, domain: 'general', order: 0 }, ...grouped] : grouped;
}
