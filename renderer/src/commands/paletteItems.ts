// What the command palette lists (components/Palette.tsx draws it), read
// from the stores when it opens: the commands that can run now, from the
// command registry (keymap.ts: their names, keys and whether they can run,
// as the menus and the application menu have them), starting an agent,
// the languages, the themes and the plugins' items; then the workspaces and
// the agents. What was run last comes first. In a detached window: Return
// to Main Window and the commands that run there.
//
// Opened over several tabs, workspaces or machines selected together
// (workbench/multiSelect.ts), it offers the commands that act on them instead
// (paletteTargets, targetedItems), as their menu would: run on them, and
// asking first where their guard would hold (from the keyboard nothing is
// held, docs/features/52-ui-components.md).

import { createElement, type ReactNode } from 'react';
import { actions, attentionList, attentionName, attentionTitle, current, focusAttention, terminalPlace, workspaceTitle } from '../actions';
import { commandItem, commandsFor } from './commandItem';
import { StatusDot } from '@workspace/session-views/components/StatusDot';
import { AGENT_KINDS, freshArgv, startArgv } from '@workspace/client-core/agents';
import { dockCurrentTab, isDetachedWindow } from '../workbench/detachedWindow';
import { confirmDialog } from '@workspace/ui/dialogState';
import { locales, t, type MessageKey } from '../i18n';
import { useKeys } from './keybindings';
import { bindCommand, commandLabel, keyHint } from './keymap';
import { readPersistent, writePersistent } from '@workspace/ui/persistentState';
import type { ObjectRef } from '@workspace/ui/objects';
import { isDetachedCommandAllowed, pluginPaletteItems } from '../plugin-host/registry';
import { usePrefs } from '../core/prefs';
import { ofWsKey, selectedGroup, useMulti } from '../workbench/multiSelect';
import { useStore } from '../state/store';
import { useTerms } from '../state/terms';
import type { DisabledReason } from '@workspace/ui/disabled';

/** What the palette lists: every command and item, or the workspaces and
 * agents to go to. */
export type PaletteMode = 'commands' | 'workspaces';

export interface PaletteEntry {
  id: string;
  label: string;
  hint?: string;
  icon?: ReactNode;
  /** Run lately: listed first while nothing is typed. */
  recent?: boolean;
  /** It cannot run on the objects selected, and why (targetedItems). */
  disabled?: boolean;
  disabledReason?: DisabledReason;
  run(): void;
}

/** The items of the command palette run last, the newest first (this
 * browser), and how many are kept. */
const RECENT_KEY = 'palette.recent';
const RECENT_MAX = 6;

function recentItems(latest?: string) {
  const saved = readPersistent(RECENT_KEY, []);
  const ids = latest === undefined ? [] : [latest];
  if (Array.isArray(saved)) {
    for (const id of saved) {
      if (typeof id === 'string' && !ids.includes(id)) ids.push(id);
      if (ids.length === RECENT_MAX) break;
    }
  }
  return ids;
}

/** Commands that open the palette, the tabs by number: the palette leaves
 * them out. */
const HIDDEN = /^(app\.commandPalette|workspace\.switch|tab\.select\d)$/;

/** The palette's commands that start an agent: each kind the registry
 * starts (conversation/kinds.ts), in its order, with the argv it gives. */
export function agentStartItems(): Array<{ id: string; label: string; argv: string[] }> {
  return AGENT_KINDS.flatMap((k) => {
    const argv = startArgv(k.id);
    return argv ? [{ id: `start:${k.id}`, label: t('action.startAgent', { kind: k.id }), argv }] : [];
  });
}

/** Runs argv in a new terminal split to the right of the focused pane, or
 * in a new tab when no pane is focused. */
async function startBeside(argv: string[]) {
  const c = current();
  if (!c) return;
  if (c.focused) await actions.split(c.m, c.focused, 'right', argv);
  else await actions.newTab(c.m, undefined, argv);
}

/** The registry's commands as the palette lists them: those that can run
 * now, not held down (gestures: push-to-talk, whose plugin's own items run
 * it by name), in a detached window those that run there. */
function commandEntries(detached: boolean): PaletteEntry[] {
  return useKeys.getState().commands.flatMap((c) => {
    if (HIDDEN.test(c.id) || c.gestures || (detached && !isDetachedCommandAllowed(c.id))) return [];
    const command = bindCommand(c.id);
    if (!command.enabled || (c.installed && !command.def)) return [];
    return [
      { id: `cmd:${c.id}`, label: commandLabel(c.id, undefined, command.def), hint: keyHint(c.id) || undefined, run: () => command.run() },
    ];
  });
}

/** The palette's items in mode, in their order. */
export function paletteItems(mode: PaletteMode): PaletteEntry[] {
  const detached = isDetachedWindow();
  const cmds = commandEntries(detached);
  if (detached) {
    cmds.unshift({
      id: 'window:returnToMain',
      label: t('window.returnToMain'),
      run: () => dockCurrentTab(),
    });
    return cmds;
  }
  const s = useStore.getState();
  const ws: PaletteEntry[] = [];
  const tm = useTerms.getState().machines;
  for (const m of s.order) {
    const st = s.machines[m];
    for (const w of tm[m]?.layout?.workspaces ?? []) {
      ws.push({
        id: `ws:${m}:${w.id}`,
        label: workspaceTitle(m, w),
        hint: st?.label,
        run: () => actions.selectWorkspace(m, w.id),
      });
    }
  }
  // An agent by its name and where it is (its workspace and tab).
  const agents: PaletteEntry[] = attentionList().map((i) => ({
    id: `agent:${i.m}:${i.terminal}`,
    label: i.unopened ? attentionName(i) : `${attentionName(i)} · ${terminalPlace(i.m, i.terminal) || attentionTitle(i)}`,
    hint: s.machines[i.m]?.label,
    icon: createElement(StatusDot, { status: i.status }),
    run: () => focusAttention(i),
  }));
  for (const a of agentStartItems())
    cmds.push({
      id: a.id,
      label: a.label,
      run: () => {
        const kind = a.id.slice('start:'.length);
        const argv = freshArgv(kind);
        if (argv) void startBeside(argv);
      },
    });
  for (const l of locales) {
    cmds.push({
      id: `locale:${l.id}`,
      label: t('action.language', { lang: l.label }),
      run: () => usePrefs.getState().setPref('locale', l.id),
    });
  }
  for (const th of ['system', 'dark', 'light'] as const) {
    cmds.push({
      id: `theme:${th}`,
      label: t('action.theme', { theme: t(`settings.appearance.theme.${th}` as MessageKey) }),
      run: () => usePrefs.getState().setPref('theme', th),
    });
  }
  cmds.push(...pluginPaletteItems());
  if (mode === 'workspaces') return [...ws, ...agents];
  // What was run last comes first (the newest first), so the commands a
  // user keeps reaching for need no typing; the rest keep their order.
  const all = [...cmds, ...ws, ...agents];
  const rank = new Map(recentItems().map((id, i) => [id, i]));
  const first = all.filter((i) => rank.has(i.id)).sort((a, b) => rank.get(a.id)! - rank.get(b.id)!);
  for (const i of first) i.recent = true;
  return [...first, ...all.filter((i) => !rank.has(i.id))];
}

/** Notes an item run from the palette's commands, which lists it first next
 * time (the workspaces' palette keeps no history). */
export function notePaletteRun(id: string) {
  writePersistent(RECENT_KEY, recentItems(id));
}

/** The objects selected together when the palette opens over them: two
 * or more tabs of a workspace, workspaces or machines (the sidebar's and
 * the tab bar's selection, workbench/multiSelect.ts), still there; none when
 * fewer are (or in a detached window, which has no such selection). */
export function paletteTargets(): ObjectRef[] | undefined {
  const sel = useMulti.getState().sel;
  if (!sel || isDetachedWindow()) return undefined;
  const ids = selectedGroup(sel);
  if (!ids) return undefined;
  switch (sel.kind) {
    case 'tab':
      return ids.map((tab): ObjectRef => ({ kind: 'tab', m: sel.m, ws: sel.ws, tab }));
    case 'workspace':
      return ids.map((key): ObjectRef => {
        const [m, ws] = ofWsKey(key);
        return { kind: 'workspace', m, ws };
      });
    case 'machine':
      return ids.map((m): ObjectRef => ({ kind: 'machine', m }));
  }
}

/** The palette's items for objects selected together: the commands that
 * act on them all (commandsFor), each as a menu of them offers it
 * (commandItem: its name, counting them as the menu's does, key, icon,
 * whether it can run on them and why not), run on them. One whose guard a
 * menu would hold asks first, as Enter on that menu's item does. */
export function targetedItems(targets: ObjectRef[]): PaletteEntry[] {
  return commandsFor(targets).map((id) => {
    const item = commandItem(id, targets);
    return {
      id: `cmd:${id}`,
      label: item.label,
      hint: item.hint,
      icon: item.icon,
      ...(item.disabled ? { disabled: true, disabledReason: item.disabledReason } : {}),
      run() {
        if (item.hold === undefined) return item.run?.();
        void confirmDialog({ title: item.label, message: item.hold, confirm: item.label, danger: true }).then((ok) => ok && item.run?.());
      },
    };
  });
}
