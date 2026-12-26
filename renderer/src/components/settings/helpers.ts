// Shared label, matching, formatting, and scoping helpers for the settings tab
// (SettingsPage.tsx and its settings/* submodules).

import type { DisabledReason } from '@workspace/ui/disabled';
import type { KeyboardEvent } from 'react';
import { hostCaps } from '../../host';
import { hasMessage, t } from '../../i18n';
import { isMac } from '../../commands/keybindings';
import { materialsAvailable } from '../../platform/materials';
import type { PluginDef } from '../../plugin-host/api';
import { isSettingHiddenByPlugin } from '../../plugin-host/registry';
import { agentKind } from '@workspace/client-core/agents';
import {
  builtinDefaults,
  defOf,
  useSettings,
  type Requirement,
  type Section,
  type SettingDef,
  type SettingState,
  type SettingEntity,
  type SettingProblem,
  type SettingValue,
} from '../../core/settings';
import { ZOOM_KEY } from '../../core/zoom';
import { KEYS_PAGE, MACHINE_PAGE, sectionOwnerPlugin, type CorePage } from '../../plugin-host/settingsCatalog';

export function schemeLabel(id: string): string {
  const k = `settings.terminal.colorScheme.dark.${id}`;
  return hasMessage(k) ? t(k) : id;
}

/** The name of the member of a family a setting is about ("Kimi Code"). */
export function entityName(e: SettingEntity): string {
  if (e.kind === 'agent') return agentKind(e.id)?.title ?? e.id;
  return maybe(`usage.provider.${e.id}`) ?? e.id;
}

/** Where a setting's words are: its own key, or for a member of a family
 * the family's ($agent), said with the member's name. */
function wordsOf(key: string): { base: string; vars?: Record<string, string> } {
  const e = defOf(key)?.entity;
  if (e && key.endsWith(`.${e.id}`))
    return { base: `settings.${key.slice(0, -e.id.length - 1)}.$` + e.kind, vars: { name: entityName(e) } };
  return { base: `settings.${key}` };
}

export function settingLabel(key: string): string {
  const w = wordsOf(key);
  return hasMessage(w.base) ? t(w.base, w.vars) : key;
}

/** A translation that may not exist. */
export function maybe(k: string, vars?: Record<string, string | number>): string | undefined {
  return hasMessage(k) ? t(k, vars) : undefined;
}

/** A setting's description: a member's own where it says more than its
 * family's (DeepSeek's balance, not limits), else its words'. */
export function desc(key: string): string | undefined {
  const w = wordsOf(key);
  return (w.vars ? maybe(`settings.${key}.desc`) : undefined) ?? maybe(`${w.base}.desc`, w.vars);
}

/** A setting's value where it applies: the machine's own, else the user's,
 * else the default. */
export function effectiveValue(
  key: string,
  machine?: string,
  values: Readonly<Record<string, SettingState | undefined>> = useSettings.getState().values,
): SettingValue | undefined {
  const v = values[key];
  return (machine ? v?.machines?.[machine] : undefined) ?? v?.value ?? builtinDefaults[key];
}

/** An option's words: "Follow default (Ask before changes)" for one that
 * follows another setting (with that setting's value where it applies),
 * else its vocabulary's word, else its own. */
export function optionLabel(
  key: string,
  option: string,
  machine?: string,
  values: Readonly<Record<string, SettingState | undefined>> = useSettings.getState().values,
): string {
  const d = defOf(key);
  if (option === 'inherit' && d?.inheritsFrom) {
    const v = effectiveValue(d.inheritsFrom, machine, values);
    return t('settings.followValue', { value: v === undefined ? '' : optionLabel(d.inheritsFrom, String(v), machine, values) });
  }
  if (d?.vocab) {
    const word = maybe(`vocab.${d.vocab}.${option}`);
    if (word) return word;
  }
  return maybe(`${wordsOf(key).base}.${option}`) ?? option;
}

/** What an option means, when its vocabulary says (a line under it in a
 * list), and what the agent of the setting calls it. */
export function optionDetail(key: string, option: string): { description?: string; detail?: string } {
  const d = defOf(key);
  return {
    description: maybe(`settings.${key}.${option}.detail`),
    detail: d?.vocab ? maybe(`vocab.${d.vocab}.${option}.desc`) : undefined,
  };
}

/** How an enum is chosen (docs/features/52, Choosing a control): from a
 * list when its set of options grows, however few it has today, so adding
 * one never changes its control (the hub refuses a segmented one); else its
 * control; else side by side when it has at most three values, else from a
 * list. The count of all its values decides, whatever the language, so
 * settings of one vocabulary look alike. */
export function enumControl(d: Pick<SettingDef, 'control' | 'enum' | 'growing'>): 'segmented' | 'select' {
  if (d.growing) return 'select';
  return d.control ?? ((d.enum?.length ?? 0) <= 3 ? 'segmented' : 'select');
}

export function useSettingAvailability(
  d: SettingDef | undefined,
  state: SettingState | undefined,
  machine?: string,
  values?: Readonly<Record<string, SettingState | undefined>>,
) {
  const locked = !!state?.locked;
  const needs = unmet(d?.requires, machine, values);
  const changeReason: DisabledReason | undefined =
    locked && d ? { text: t('settings.lockedByFlag', { flag: `--${d.flag ?? d.key}` }) } : undefined;
  const controlReason = changeReason ?? (needs ? { text: requirementText(needs) } : undefined);
  return { locked, needs, changeReason, controlReason };
}

/** The first of requirements that the settings (where they apply on the
 * machine, if one) do not meet. */
export function unmet(
  requirements: readonly Requirement[] | undefined,
  machine?: string,
  values?: Readonly<Record<string, SettingState | undefined>>,
): Requirement | undefined {
  return requirements?.find((r) => {
    const v = effectiveValue(r.key, machine, values);
    return !r.values.some((x) => JSON.stringify(x) === JSON.stringify(v));
  });
}

/** What a requirement asks, in words: "Turn on “Allow full access” first." */
export function requirementText(r: Requirement): string {
  const other = defOf(r.key);
  const setting = settingLabel(r.key);
  if (other?.type === 'bool' && r.values.length === 1 && r.values[0] === true) return t('settings.requires.on', { setting });
  return t('settings.requires.value', {
    setting,
    value: r.values.map((v) => valueLabel({ key: r.key, type: other?.type ?? 'string' }, v)).join(' / '),
  });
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

/** Whether a setting matches a search: its label, description, options and
 * its key's own name, and its whole key when the query names one (has a
 * dot). A page's name finds the page (its link among the results), not
 * every setting on it through their keys. */
export function matchesSearch(d: Pick<SettingDef, 'key' | 'enum'> & { section?: string }, q: string): boolean {
  const options = (d.enum ?? []).map((o) => (d.key.startsWith('terminal.colorScheme.') ? schemeLabel(o) : optionLabel(d.key, o)));
  const name = d.key.slice(d.key.lastIndexOf('.') + 1);
  return matchesText([settingLabel(d.key), desc(d.key), q.includes('.') ? d.key : name, ...options], q);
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
 * internal keys declared by plugins. */
export function shownInRowsFor(d: SettingDef, plugins?: readonly PluginDef[]): boolean {
  if (d.key.startsWith('terminal.colors.')) return false;
  if (isSettingHiddenByPlugin(d.key, plugins)) return false;
  if (d.key === 'terminal.optionIsMeta' && !isMac) return false;
  if (d.key === ZOOM_KEY && !hostCaps().zoom) return false;
  if ((d.key === 'window.material' || d.key === 'window.opacity') && !materialsAvailable()) return false;
  return true;
}

/** Unary predicate safe to pass directly to Array.prototype.filter. */
export function shownInRows(d: SettingDef): boolean {
  return shownInRowsFor(d);
}

/** How a number is written: grouped digits, no exponent. */
export function formatNumber(n: number | undefined): string {
  return n === undefined ? '' : n.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

/** How a value is shown: On/Off, an option's label, or the value. */
export function valueLabel(d: Pick<SettingDef, 'key' | 'type'>, v: SettingValue, machine?: string): string {
  if (d.type === 'bool') return t(v ? 'settings.on' : 'settings.off');
  if (d.type === 'enum') return optionLabel(d.key, String(v), machine);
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
