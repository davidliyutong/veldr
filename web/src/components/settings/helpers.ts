// Shared label, matching, formatting, and scoping helpers for the settings tab
// (SettingsPage.tsx and its settings/* submodules).

import type { KeyboardEvent } from 'react';
import { hostCaps } from '../../host';
import { hasMessage, t } from '../../i18n';
import { isMac } from '../../keybindings';
import type { MachineState } from '../../lib/machine';
import { materialsAvailable } from '../../materials';
import type { PluginDef } from '../../plugins/api';
import type { Section, SettingDef, SettingProblem, SettingValue } from '../../settings';
import { ZOOM_KEY } from '../../zoom';
import { schemeLabel } from './Colors';
import { KEYS_PAGE, MACHINE_PAGE, sectionOwnerPlugin, type CorePage } from './pages';

/** Lists longer than this are searchable pickers rather than segmented
 * controls or native selects. */
export const SEGMENTS = 4;

export function settingLabel(key: string): string {
  const k = `settings.${key}`;
  return hasMessage(k) ? t(k) : key;
}

/** A translation that may not exist. */
export function maybe(k: string): string | undefined {
  return hasMessage(k) ? t(k) : undefined;
}

export function desc(key: string): string | undefined {
  return maybe(`settings.${key}.desc`);
}

export function optionLabel(key: string, option: string): string {
  const k = `settings.${key}.${option}`;
  return hasMessage(k) ? t(k) : option;
}

export function sectionLabel(id: string): string {
  const k = `settings.section.${id}`;
  return hasMessage(k) ? t(k) : id;
}

export function groupLabel(id: string): string {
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
export function shownInRows(d: SettingDef): boolean {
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

/** How a number is written: grouped digits, no exponent. */
export function formatNumber(n: number | undefined): string {
  return n === undefined ? '' : n.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

/** How a value is shown: On/Off, an option's label, or the value. */
export function valueLabel(d: Pick<SettingDef, 'key' | 'type'>, v: SettingValue): string {
  if (d.type === 'bool') return t(v ? 'settings.on' : 'settings.off');
  if (d.type === 'enum') return optionLabel(d.key, String(v));
  return Array.isArray(v) ? v.join(', ') : String(v);
}

/** Escape restores a field, and goes no further (the search keeps its query). */
export function stopEscape(e: KeyboardEvent) {
  e.stopPropagation();
  e.nativeEvent.stopImmediatePropagation();
}

export interface PageLabelContext {
  core: readonly CorePage[];
  plugins: readonly PluginDef[];
  allSections: readonly Section[];
}

/** A page's name: a core page's, its section's, else its plugin's (a page for extra alone). */
export function resolvePageLabel(id: string, ctx: PageLabelContext): string {
  const own = ctx.core.find((p) => p.id === id);
  if (own) return own.label();
  if (hasMessage(`settings.section.${id}`)) return sectionLabel(id);
  const p = ctx.plugins.find((x) => x.id === sectionOwnerPlugin(id, ctx.allSections, ctx.plugins));
  return p ? t(p.title) : id;
}

/** A page's name in the navigation. */
export function resolveNavLabel(id: string, ctx: PageLabelContext): string {
  return id === KEYS_PAGE
    ? t('settings.section.keyboard')
    : id === MACHINE_PAGE
      ? t('settings.machine.overview')
      : resolvePageLabel(id, ctx);
}
