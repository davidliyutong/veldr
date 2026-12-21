// @state keybindings | Window and keyboard platform | newer binding revision or reconnect | reload platform bindings | retire superseded requests | Hub keybindings file and command registry
// @state-input keybinding-rules | A hub update replaces the effective bindings for this platform
// The keybindings (backend/kernel/config/keybindings): commands, their default keys and
// the user's rules from GET /api/ui/keybindings, kept current by the hub's
// "keybindings" pushes on /ws. The hub works out the bindings in effect on
// each platform; the page takes its platform's (keymap.ts matches keys
// against them). Until the hub answers, the defaults of
// spec/generated/registry.json apply.

import { latestLoad } from '../lib/listReader';
import { create } from 'zustand';
import registry from '../../../spec/generated/registry.json';
import { ApiError, ClientCode, codeText, jsonBody, jsonInit, request } from '../lib/api';
import { SETTINGS_ERRORS, settingsFailure } from '../core/settings';

export type When = 'terminal' | 'editor' | 'vscode' | 'dialog' | 'always';

export interface Binding {
  key: string;
  command: string;
  when: When;
}

export interface Command {
  id: string;
  installed?: true;
  section: string;
  when: When;
  /** A command held down (push-to-talk): its keys may also be a modifier
   * held alone ("alt") or tapped twice ("alt alt"), keys.ts gestureOf. */
  gestures?: boolean;
}

export interface Conflict {
  key: string;
  commands: string[];
  prefix?: boolean;
}

export interface KeyProblem {
  index: number;
  code: string;
  detail?: string;
}

/** A rule of the user's file, as written there. */
export type UserRules = readonly unknown[];

function targets(rule: unknown, command: string): boolean {
  if (!rule || typeof rule !== 'object' || !('command' in rule)) return false;
  return rule.command === command || rule.command === '-' + command;
}

export const hasUserRules = (user: UserRules, command: string) => user.some((rule) => targets(rule, command));

export type Platform = 'mac' | 'windows' | 'linux';

export { isMac, isWindows, osPlatform, type OS } from '@workspace/input/keys';
import { osPlatform, type OS } from '@workspace/input/keys';

/** The platform whose bindings apply: the desktop app on macOS, Windows or
 * Linux. */
export function platform(os: OS | boolean = osPlatform): Platform {
  return typeof os === 'boolean' ? (os ? 'mac' : 'linux') : os;
}

interface KeyStore {
  loaded: boolean;
  revision?: string;
  sections: { id: string; order: number }[];
  commands: Command[];
  defaults: Binding[];
  user: UserRules;
  effective: Binding[];
  conflicts: Conflict[];
  problems: KeyProblem[];
  file: string;
}

const builtin = registry.keybindings as Record<Platform, Binding[]>;

export const useKeys = create<KeyStore>(() => ({
  loaded: false,
  sections: [],
  commands: registry.commands as Command[],
  defaults: builtin[platform()],
  user: [],
  effective: builtin[platform()],
  conflicts: [],
  problems: [],
  file: '',
}));

let bindingGeneration = 0;

/** Applies a "keybindings" push (or a change's reply). */
export function applyKeybindings(m: {
  commands?: unknown;
  defaults?: unknown;
  sections?: unknown;
  revision?: unknown;
  user?: unknown;
  effective?: unknown;
  conflicts?: unknown;
  problems?: unknown;
}) {
  const p = platform();
  const effective = (m.effective as Record<string, Binding[]> | undefined)?.[p];
  if (!Array.isArray(effective)) return;
  bindingGeneration++;
  useKeys.setState({
    ...(Array.isArray(m.commands) && { commands: m.commands as Command[] }),
    ...(Array.isArray(m.sections) && { sections: m.sections }),
    ...(!!m.defaults && { defaults: (m.defaults as Record<Platform, Binding[]>)[p] }),
    revision: typeof m.revision === 'string' ? m.revision : undefined,
    user: Array.isArray(m.user) ? m.user : [],
    effective,
    conflicts: (m.conflicts as Record<string, Conflict[]> | undefined)?.[p] ?? [],
    problems: Array.isArray(m.problems) ? (m.problems as KeyProblem[]) : [],
  });
}

export const loadKeybindings = latestLoad(async (signal) => {
  const before = bindingGeneration;
  const commands = useKeys.getState().commands;
  try {
    const r = await fetch('/api/ui/keybindings', { signal });
    if (!r.ok) return false;
    const j = await r.json();
    if (signal.aborted) return false;
    useKeys.setState({
      loaded: true,
      // A rules-only push supersedes the GET's rules, but leaves its catalog valid.
      ...(useKeys.getState().commands === commands && {
        sections: j.sections ?? [],
        commands: j.commands ?? [],
        defaults: j.defaults?.[platform()] ?? [],
      }),
      file: j.file ?? '',
    });
    if (!signal.aborted && bindingGeneration === before) applyKeybindings(j);
    return true;
  } catch {
    return false;
  }
});

type SaveResult = { ok: true; revision: string } | { ok: false; error: string };

/** The rule array belongs to the edit's starting revision, including undo. */
export async function saveUserRules(rules: UserRules, expected: string | undefined): Promise<SaveResult> {
  const before = bindingGeneration;
  if (!expected || expected !== useKeys.getState().revision) {
    if (!useKeys.getState().revision) void loadKeybindings();
    return { ok: false, error: codeText('conflict', SETTINGS_ERRORS) };
  }
  try {
    const r = await request(`/api/ui/keybindings?expectedRevision=${encodeURIComponent(expected)}`, jsonInit('PUT', rules));
    const j = await jsonBody(r);
    if (!r.ok) {
      if (r.status === 409 || r.status >= 500) void loadKeybindings();
      return { ok: false, error: settingsFailure(r, j, () => true) };
    }
    if (
      !j ||
      typeof j.revision !== 'string' ||
      !Array.isArray(j.user) ||
      !Array.isArray((j.effective as Record<string, unknown> | undefined)?.[platform()])
    ) {
      void loadKeybindings();
      return { ok: false, error: codeText(ClientCode.Network, SETTINGS_ERRORS) };
    }
    if (bindingGeneration === before) applyKeybindings({ ...j, revision: j.revision });
    else if (useKeys.getState().revision !== j.revision) void loadKeybindings();
    return { ok: true, revision: j.revision };
  } catch (e) {
    void loadKeybindings();
    return { ok: false, error: codeText(e instanceof ApiError ? e.code : ClientCode.Network, SETTINGS_ERRORS) };
  }
}

/** The rules that give a command the keys in `keys`: rules of other commands
 * are kept, the command's own are replaced, and defaults it no longer has
 * are removed with "-<command>" rules. */
export function rulesFor(user: UserRules, defaults: Binding[], command: string, keys: string[]) {
  const out = resetRules(user, command);
  const own = defaults.filter((d) => d.command === command).map((d) => d.key);
  for (const k of own) if (!keys.includes(k)) out.push({ key: k, command: `-${command}` });
  for (const k of keys) if (!own.includes(k)) out.push({ key: k, command });
  return out;
}

/** The rules without any of the command's: its defaults again. */
export function resetRules(user: UserRules, command: string) {
  return user.filter((rule) => !targets(rule, command));
}

/** The keys in effect for a command, in order. */
export function keysOf(effective: Binding[], command: string): string[] {
  return effective.filter((b) => b.command === command).map((b) => b.key);
}
