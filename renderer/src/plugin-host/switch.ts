// Every interactive or delegated switch is bound to a registration,
// settings snapshot and scope before waiting for a decision.
import {
  compareGlobalSetting,
  compareMachineSetting,
  machineScoped,
  editMachineSetting,
  resetSetting,
  setSetting,
  useSettings,
  type SettingState,
  type SettingValue,
} from '../core/settings';
import { hasHubPlugin, pluginRow } from '../core/hubPlugins';
import { useStore } from '../state/store';
import { useTerms } from '../state/terms';
import { captureWrite } from '../state/writeContext';
import { allPlugins, capturePluginSwitch, enableSetting, pluginSwitchesOn } from './registry';

import { confirmDialog } from '@workspace/ui/dialogState';
import { t } from '../i18n';
import type { PluginDef } from './api';
import * as L from '../core/layout';

// A global switch only affects machines inheriting it. The confirmation
// covers specific panes, so replacing one with another is a new decision.
export function affectedPanes(
  plugin: PluginDef,
  row: SettingState,
  enabled: boolean,
  machine?: string,
  machines: Record<string, { layout?: L.Layout }> = useTerms.getState().machines,
) {
  const panes = new Set<string>();
  if (enabled) return panes;
  for (const [id, { layout }] of Object.entries(machines)) {
    if (!layout || (machine !== undefined && machine !== id)) continue;
    const override = row.machines?.[id];
    if (machine === undefined && override !== undefined) continue;
    if ((override ?? row.value) !== true) continue;
    for (const ws of layout.workspaces) {
      const add = ({ key }: { key: string }) => panes.add(JSON.stringify([id, ws.id, key]));
      L.pluginViews(ws, plugin.id).forEach(add);
      if (plugin.legacyLeafKind === 'code') L.codeViews(ws).forEach(add);
    }
  }
  return panes;
}

type Change =
  | { kind: 'user'; value: SettingValue | undefined }
  | { kind: 'machine'; machine: string; value: SettingValue | undefined }
  | { kind: 'copy'; machine: string; from: string; value: SettingValue };

type Edit = Change | { kind: 'orphan'; machine: string; expected: SettingValue };

function planSwitch(plugin: PluginDef, row: SettingState | undefined, target: Change, requirement: 'ready' | 'configured' = 'configured') {
  const value = target.value ?? null;
  if (value !== null && typeof value !== 'boolean') return;
  const machine = target.kind === 'user' ? undefined : target.machine;
  const settings = useSettings.getState();
  const key = enableSetting(plugin);
  const def = settings.defs.find((d) => d.key === key);
  const permitted = captureWrite(machine, requirement);
  const sameSwitch = capturePluginSwitch(plugin, settings.values);
  const current = () => permitted() && sameSwitch();
  if (!key || !row || settings.values[key] !== row || def?.type !== 'bool' || row.locked || typeof row.value !== 'boolean' || !current())
    return;
  const enabled = value ?? (machine === undefined ? def.default : row.value);
  if (typeof enabled !== 'boolean') return;
  const slot = hasHubPlugin(plugin) ? pluginRow(plugin.id) : undefined;
  if (hasHubPlugin(plugin) && !slot) return;
  const reload = slot?.reload && !plugin.enableSetting;
  const panes = reload ? new Set<string>() : affectedPanes(plugin, row, enabled, machine);
  const release = !reload && !enabled && row.value && plugin.releaseNotice;
  const host = machine === undefined ? undefined : useStore.getState().machines[machine];
  let commit: () => Promise<string | undefined>;
  if (machine === undefined) {
    commit = () => compareGlobalSetting(key, row, value);
  } else {
    if (!host || def.owner !== 'backend' || !machineScoped(def, host)) return;
    const destination = { kind: host.kind, target: host.target ?? '' };
    commit = () => editMachineSetting(key, machine, row, value, { destination, from: target.kind === 'copy' ? target.from : undefined });
  }
  const write = () => {
    if (!current()) return t('settings.error.conflict');
    if (!reload) for (const key of affectedPanes(plugin, row, enabled, machine)) if (!panes.has(key)) return t('settings.error.conflict');
    return commit();
  };
  return { count: panes.size, release, enabled, permitted, write };
}

// A disabled pane can only turn its own feature on. Disabling belongs
// to settings, where the user can review the affected panes.
export async function enablePlugin(id: string, machine: string): Promise<string | undefined> {
  const plugin = allPlugins().find((p) => p.id === id);
  const key = plugin && enableSetting(plugin);
  const settings = useSettings.getState();
  if (!plugin || !key) return t('settings.error.unknown');
  const scope = settings.defs.find((d) => d.key === key)?.scope;
  const change = planSwitch(
    plugin,
    settings.values[key],
    scope === 'app' ? { kind: 'user', value: true } : { kind: 'machine', machine, value: true },
  );
  if (!change) return t('settings.error.scope');
  return change.write();
}

export type PluginSwitchChoice =
  | { readonly id: string; readonly enabled: boolean; readonly scope?: never }
  | { readonly id: string; readonly scope: 'machine'; readonly enabled: boolean | null };

export function preparePluginSwitch(choice: PluginSwitchChoice, machine: string) {
  const settings = useSettings.getState();
  const plugin = allPlugins().find((p) => p.id === choice.id);
  const key = plugin && enableSetting(plugin);
  if (!plugin || !key) return;
  const row = settings.values[key];
  const def = settings.defs.find((d) => d.key === key);
  const entry = pluginSwitchesOn(machine, choice.id)?.[0];
  if (!row || !entry?.switchable || entry.suspended) return;
  if (choice.scope === 'machine') {
    if (entry.override === undefined) return;
  } else if (def?.scope !== 'app' || row.machines) return;
  const target: Change =
    choice.scope === 'machine' ? { kind: 'machine', machine, value: choice.enabled ?? undefined } : { kind: 'user', value: choice.enabled };
  const change = planSwitch(plugin, row, target, 'ready');
  // Delegation has no interactive pane confirmation.
  if (!change || change.count || change.release) return;
  return async () => {
    const error = await change.write();
    const saved = useSettings.getState().values[key];
    if (error || !change.permitted() || !saved) return false;
    return choice.scope === 'machine'
      ? (saved.machines?.[machine] ?? null) === choice.enabled && (choice.enabled !== null || saved.value === change.enabled)
      : saved.value === choice.enabled;
  };
}

type Result = { kind: 'cancelled' } | { kind: 'saved' } | { kind: 'failed'; error: string };

// The management page, individual settings, search results and undo all
// make the same decision before changing a plugin's effective switch.
export async function editSetting(key: string, seen: SettingState | undefined, edit: Edit, current: () => boolean): Promise<Result> {
  if (!current()) return { kind: 'cancelled' };
  if (edit.kind === 'orphan') {
    const error = await compareMachineSetting({ key, machine: edit.machine, expected: edit.expected, value: null, orphan: true });
    return error ? { kind: 'failed', error } : { kind: 'saved' };
  }
  const { value } = edit;
  const plugin = allPlugins().find((p) => enableSetting(p) === key);
  if (plugin) {
    const change = planSwitch(plugin, seen, edit);
    if (!change) return { kind: 'failed', error: t('settings.error.conflict') };
    if (change.count || change.release) {
      const name = t(plugin.title);
      const ok = await confirmDialog({
        title: t('plugins.page.disableTitle', { plugin: name }),
        message: [
          change.count &&
            t(plugin.liveViews ? 'plugins.page.disableLiveBody' : 'plugins.page.disableBody', {
              plugin: name,
              n: change.count,
            }),
          change.release && t(change.release),
        ]
          .filter(Boolean)
          .join('\n\n'),
        confirm: t('plugins.page.disableConfirm'),
        danger: !!plugin.liveViews,
      });
      if (!ok || !current()) return { kind: 'cancelled' };
    }
    const error = await change.write();
    return error ? { kind: 'failed', error } : { kind: 'saved' };
  }
  const error = await (edit.kind !== 'user'
    ? editMachineSetting(key, edit.machine, seen, value ?? null, { from: edit.kind === 'copy' ? edit.from : undefined })
    : value === undefined
      ? resetSetting(key)
      : setSetting(key, value));
  return error ? { kind: 'failed', error } : { kind: 'saved' };
}
