// The pages of the settings tab's navigation (SettingsPage.tsx), organized
// into 6 logical domains:
//   1. general  (General & Appearance)
//   2. terminal (Terminal)
//   3. ai       (AI & Agents)
//   4. plugins  (Plugins & Tools)
//   5. remote   (Remote Access & Security)
//   6. system   (System & Maintenance)
// A core page is the app's own page (not a section's rows nor a plugin's):
// registerCorePage adds one, which SettingsPage shows when it is chosen.

import type { ComponentType, ReactNode } from 'react';
import { create } from 'zustand';
import type { Section, SettingDef } from '../../settings';
import type { SettingsView } from '../../state/store';
import type { PluginDef, SettingControlProps } from '../../plugins/api';
import { pluginSection, sectionPlugin } from '../../plugins/registry';

export const KEYS_PAGE = 'keys';
export const MACHINE_PAGE = 'machine';
/** The plugins and their switches (the section of plugins.<id>.enabled). */
export const PLUGINS_PAGE = 'plugins';
/** The page the user's settings open at. */
export const FIRST_PAGE = 'appearance';

export type SettingsDomainId = 'general' | 'terminal' | 'ai' | 'plugins' | 'remote' | 'system';

export const SETTINGS_DOMAINS: readonly SettingsDomainId[] = ['general', 'terminal', 'ai', 'plugins', 'remote', 'system'] as const;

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
  /** Its place among the hub's sections that are not advanced (Section.order). */
  order: number;
  /** Its name in the navigation and its title. */
  label(): string;
  component: ComponentType<CorePageProps>;
  /** The hub's sections it shows itself (with `section`), which the
   * navigation leaves out. */
  sections?: readonly string[];
  /** Optional dynamic visibility predicate (defaults to true). */
  visible?(): boolean;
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

/** A page of the navigation: a section, a core page, or one of its own. */
export interface Page {
  id: string;
  advanced?: boolean;
  /** The plugin whose settings it has. */
  plugin?: string;
  /** The core page it is. */
  core?: CorePage;
}

/** Canonical domain and within-domain order for built-in settings page IDs. */
const PAGE_PLACEMENT: Readonly<Record<string, { domain: SettingsDomainId; order: number }>> = {
  // 1. General & Appearance
  [MACHINE_PAGE]: { domain: 'general', order: 0 },
  appearance: { domain: 'general', order: 10 },
  colors: { domain: 'general', order: 20 },
  [KEYS_PAGE]: { domain: 'general', order: 30 },
  notifications: { domain: 'general', order: 40 },

  // 2. Terminal
  terminal: { domain: 'terminal', order: 10 },
  layout: { domain: 'terminal', order: 20 },

  // 3. AI & Agents
  aiproviders: { domain: 'ai', order: 10 },
  providers: { domain: 'ai', order: 10 },
  ai: { domain: 'ai', order: 20 },
  agents: { domain: 'ai', order: 30 },
  chat: { domain: 'ai', order: 40 },
  usage: { domain: 'ai', order: 50 },

  // 4. Plugins & Tools
  [PLUGINS_PAGE]: { domain: 'plugins', order: 10 },
  files: { domain: 'plugins', order: 20 },
  git: { domain: 'plugins', order: 30 },
  search: { domain: 'plugins', order: 40 },
  browser: { domain: 'plugins', order: 50 },
  codeServer: { domain: 'plugins', order: 60 },
  vscode: { domain: 'plugins', order: 60 },
  gui: { domain: 'plugins', order: 70 },
  databases: { domain: 'plugins', order: 80 },
  whiteboard: { domain: 'plugins', order: 90 },
  collab: { domain: 'plugins', order: 100 },
  vault: { domain: 'plugins', order: 110 },
  history: { domain: 'plugins', order: 120 },
  monitor: { domain: 'plugins', order: 130 },
  transfers: { domain: 'plugins', order: 140 },

  // 5. Remote Access & Security
  remote: { domain: 'remote', order: 10 },
  hubs: { domain: 'remote', order: 20 },
  devices: { domain: 'remote', order: 30 },
  access: { domain: 'remote', order: 40 },
  audit: { domain: 'remote', order: 50 },
  security: { domain: 'remote', order: 60 },

  // 6. System & Maintenance
  performance: { domain: 'system', order: 10 },
  deps: { domain: 'system', order: 20 },
  machines: { domain: 'system', order: 30 },
};

const AI_PLUGINS = new Set(['ai', 'agents', 'chat', 'usage']);

/** Returns the logical Settings domain that owns `page`. */
export function domainOfPage(page: Pick<Page, 'id' | 'advanced' | 'plugin'>): SettingsDomainId {
  const direct = PAGE_PLACEMENT[page.id];
  if (direct) return direct.domain;
  if (page.plugin) return AI_PLUGINS.has(page.plugin) ? 'ai' : 'plugins';
  if (page.advanced) return 'system';
  return 'general';
}

function pageRankInDomain(page: Page, index: number): number {
  const direct = PAGE_PLACEMENT[page.id];
  return direct ? direct.order : 1000 + index;
}

/** Groups settings pages into the 6 logical domains, omitting empty domains and
 * sorting pages deterministically within each domain while keeping every input page. */
export function groupSettingsPages(pages: readonly Page[]): DomainGroup[] {
  const buckets = new Map<SettingsDomainId, { page: Page; rank: number; index: number }[]>();
  for (let i = 0; i < pages.length; i++) {
    const page = pages[i]!;
    const domain = domainOfPage(page);
    const entry = { page, rank: pageRankInDomain(page, i), index: i };
    const list = buckets.get(domain);
    if (list) list.push(entry);
    else buckets.set(domain, [entry]);
  }
  const groups: DomainGroup[] = [];
  for (const id of SETTINGS_DOMAINS) {
    const entries = buckets.get(id);
    if (!entries?.length) continue;
    entries.sort((a, b) => a.rank - b.rank || a.index - b.index);
    groups.push({ id, labelKey: DOMAIN_LABEL_KEYS[id], pages: entries.map((e) => e.page) });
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
  if (defs.some((d) => d.section === section) || p.settings?.extra || (p.id === 'browser' && webAppsAvailable)) {
    return section;
  }
  return undefined;
}

/** The pages of plugins' settings: their sections with settings shown, and
 * (with extra, in the user's scope) the pages a plugin names for its extra alone. */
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
    if (plugin) out.push({ id: s.id, plugin, ...(s.advanced ? { advanced: true } : {}) });
  }
  if (user) {
    for (const p of plugins) {
      const id = p.settings?.section;
      const keep = !!id && (!!p.settings?.extra || (p.id === 'browser' && webApps));
      if (keep && !out.some((x) => x.id === id)) out.push({ id, plugin: p.id });
    }
  }
  const rank = (p: Page) => {
    const i = plugins.findIndex((x) => x.id === p.plugin);
    return i < 0 ? plugins.length : i;
  };
  return out.sort((a, b) => rank(a) - rank(b));
}

/** The navigation's pages of a scope, ordered by the 6 Settings domains.
 * shown: the sections with settings shown in it; all: every section the hub has;
 * machine: a machine's scope; webApps: whether desktop Web Apps settings are available. */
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
  const own = (s: Section) => !s.advanced && s.id !== PLUGINS_PAGE && !sectionOwnerPlugin(s.id, o.all, o.plugins);
  const main: { page: Page; order: number }[] = shown.filter(own).map((s) => ({ page: { id: s.id }, order: s.order }));
  for (const p of [...core].sort((a, b) => a.order - b.order)) {
    const at = main.findIndex((x) => !x.page.core && x.order > p.order);
    main.splice(at < 0 ? main.length : at, 0, { page: { id: p.id, core: p }, order: p.order });
  }
  const raw: Page[] = [
    ...main.map((x) => x.page),
    ...(o.machine ? [] : [{ id: PLUGINS_PAGE }]),
    ...pluginPages(shown, o.all, o.plugins, !o.machine, o.webApps ?? false),
    ...(o.machine ? [] : [{ id: KEYS_PAGE }]),
    ...shown.filter((s) => s.advanced && !sectionOwnerPlugin(s.id, o.all, o.plugins)).map((s) => ({ id: s.id, advanced: true })),
  ];
  const grouped = groupSettingsPages(raw).flatMap((g) => g.pages);
  return o.machine ? [{ id: MACHINE_PAGE }, ...grouped] : grouped;
}
