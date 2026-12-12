// The hub's settings file as the user reaches it: opening it on the hub's
// own machine, and telling, wherever the user is, when the hub cannot use
// it (not JSON): the defaults are in effect until it is fixed.

import { t } from './i18n';
import { actions } from './actions';
import { hostCaps } from './host';
import { useSettings, type SettingProblem } from './settings';
import { useStore } from './state/store';

/** The hub's own machine when it is ready and the user may change files:
 * where settings.json and its siblings are opened. */
export function hubMachine(): string | undefined {
  const s = useStore.getState();
  if (s.viewOnly) return undefined;
  return s.order.map((id) => s.machines[id]).find((m) => m?.kind === 'local' && m.status === 'ready' && !m.code)?.id;
}

/** Opens file (one of the hub's) in an editor on the hub's machine, at
 * line; false when there is none to open it in. */
export function openHubFile(file: string, line = 1): boolean {
  const m = hubMachine();
  if (!m || !file) return false;
  // The file's pane is shown; the settings tab stays in the bar.
  useStore.getState().showSettingsTab(false);
  void actions.openPath(m, file, { line });
  return true;
}

/** The line (from 1) of a setting's key in a settings file's text: in the
 * block of machine's own values ("[machine:<id>]") for a machine, else the
 * first at the top level; undefined when the file does not set it. */
export function lineOfSetting(text: string, key: string, machine?: string): number | undefined {
  const quoted = (s: string) => JSON.stringify(s);
  let from = 0;
  if (machine) {
    const block = text.indexOf(quoted(`[machine:${machine}]`));
    if (block < 0) return undefined;
    from = block;
  }
  const re = new RegExp(`${quoted(key).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:`, 'g');
  re.lastIndex = from;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    // A key of the top level is not inside a machine's block.
    if (!machine && /"\[machine:[^"]*\]"\s*:\s*\{[^{}]*$/.test(text.slice(0, m.index))) continue;
    return text.slice(0, m.index).split('\n').length;
  }
  return undefined;
}

/** Whether a settings file of the given owner can be opened directly in an
 * editor on the hub's machine (in remote mode, local UI files live on this
 * client host rather than the remote Hub, so they fall back to copying path). */
export function canOpenSettingsFile(owner: 'ui' | 'backend' | 'all' = 'all'): boolean {
  if (owner === 'ui' && hostCaps().mode === 'remote') return false;
  return !!hubMachine();
}

/** Opens a settings file when reachable on the hub's machine, at line;
 * false otherwise. */
export function openSettingsFile(file: string, owner: 'ui' | 'backend' | 'all' = 'all', line?: number): boolean {
  if (!canOpenSettingsFile(owner)) return false;
  return openHubFile(file, line);
}

const unreadable = (problems: readonly SettingProblem[]) => problems.find((p) => p.code === 'parse' && !p.key);

/** Shows a warning each time the settings file stops being usable, with a
 * button that opens it; returns the unsubscribe. */
export function followSettingsFile(): () => void {
  return useSettings.subscribe((s, prev) => {
    const now = unreadable(s.problems);
    if (!now || unreadable(prev.problems)) return;
    const file = s.file || s.uiFile;
    const open =
      file && hubMachine() ? { label: t('settings.fileBroken.open'), run: () => void openHubFile(file), sticky: true } : undefined;
    useStore.getState().toast(t('settings.fileBroken', { detail: now.detail ?? '' }), open, 30_000, 'warning');
  });
}
