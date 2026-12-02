// The pages of the settings tab's navigation (SettingsPage.tsx), in order: a
// machine's overview (in its scope), the hub's sections that are not
// advanced with the core pages among them by their order, the plugins and
// the plugins' pages, the keyboard shortcuts, then the advanced sections.
// A core page is the app's own page (not a section's rows nor a plugin's):
// registerCorePage adds one, which SettingsPage shows when it is chosen.

import type { ComponentType, ReactNode } from 'react';
import { create } from 'zustand';
import type { Section } from '../../settings';
import type { SettingsView } from '../../state/store';
import type { PluginDef, SettingControlProps } from '../../plugins/api';
import { sectionPlugin } from '../../plugins/registry';

export const KEYS_PAGE = 'keys';
export const MACHINE_PAGE = 'machine';
/** The plugins and their switches (the section of plugins.<id>.enabled). */
export const PLUGINS_PAGE = 'plugins';
/** The page the user's settings open at. */
export const FIRST_PAGE = 'appearance';

/** The page a view shows: the one asked for, else a machine's overview in
 * its scope and the first page in the user's. */
export const pageOf = (view: SettingsView) => view.page ?? (view.machine ? MACHINE_PAGE : FIRST_PAGE);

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
  /** The plugin whose settings it has: listed under the plugins. */
  plugin?: string;
  /** The core page it is. */
  core?: CorePage;
}

/** The pages of plugins' settings, in the plugins' order: their sections
 * with settings shown, and (with extra, in the user's scope) the pages a
 * plugin names for its extra alone. */
function pluginPages(shown: readonly Section[], all: readonly Section[], plugins: readonly PluginDef[], user: boolean): Page[] {
  const out: Page[] = [];
  for (const s of shown) {
    const plugin = sectionPlugin(s.id, all);
    if (plugin) out.push({ id: s.id, plugin });
  }
  if (user) {
    for (const p of plugins) {
      const id = p.settings?.section;
      if (id && p.settings?.extra && !out.some((x) => x.id === id)) out.push({ id, plugin: p.id });
    }
  }
  const rank = (p: Page) => {
    const i = plugins.findIndex((x) => x.id === p.plugin);
    return i < 0 ? plugins.length : i;
  };
  return out.sort((a, b) => rank(a) - rank(b));
}

/** The navigation's pages of a scope. shown: the sections with settings
 * shown in it; all: every section the hub has; machine: a machine's scope. */
export function settingsPages(o: {
  shown: readonly Section[];
  all: readonly Section[];
  plugins: readonly PluginDef[];
  core: readonly CorePage[];
  machine: boolean;
}): Page[] {
  const core = o.machine ? [] : o.core.filter((p) => p.visible?.() ?? true);
  const claimed = new Set(core.flatMap((p) => p.sections ?? []));
  const shown = o.shown.filter((s) => !claimed.has(s.id));
  const own = (s: Section) => !s.advanced && s.id !== PLUGINS_PAGE && !sectionPlugin(s.id, o.all);
  // The sections in the hub's order, each core page before the first
  // section of a greater order.
  const main: { page: Page; order: number }[] = shown.filter(own).map((s) => ({ page: { id: s.id }, order: s.order }));
  for (const p of [...core].sort((a, b) => a.order - b.order)) {
    const at = main.findIndex((x) => !x.page.core && x.order > p.order);
    main.splice(at < 0 ? main.length : at, 0, { page: { id: p.id, core: p }, order: p.order });
  }
  return [
    ...(o.machine ? [{ id: MACHINE_PAGE }] : []),
    ...main.map((x) => x.page),
    ...(o.machine ? [] : [{ id: PLUGINS_PAGE }]),
    ...pluginPages(shown, o.all, o.plugins, !o.machine),
    ...(o.machine ? [] : [{ id: KEYS_PAGE }]),
    ...shown.filter((s) => s.advanced && !sectionPlugin(s.id, o.all)).map((s) => ({ id: s.id, advanced: true })),
  ];
}
