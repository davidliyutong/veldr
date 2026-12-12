// The settings of the hub and of the user interfaces (backend/kernel/config/settings):
// definitions and values from GET /api/settings, kept current by the hub's
// "settings" pushes on /ws, changed with PUT and DELETE. The settings tab
// renders itself from the definitions; prefs.ts reads the values the UI
// uses. Until the hub answers, the defaults of spec/generated/registry.json
// apply (the same build's registry).

import { create } from 'zustand';
import registry from '../../spec/generated/registry.json';
import { canOperate, type Level } from './access';
import { hostCaps } from './host';
import { ApiError, ClientCode, codeText, failureCode, jsonBody, jsonInit, request, type AnswerBody } from './lib/api';
import { hasMessage, t, type MessageKey } from './i18n';

export type SettingType = 'bool' | 'number' | 'string' | 'enum' | 'color' | 'list';
export type SettingValue = boolean | number | string | string[];

/** When a change applies, when not at once (backend settings/define.ts). */
export type SettingEffect = 'reload' | 'newTerminals' | 'newPanes' | 'newChats' | 'reconnect' | 'restart' | 'coreStart';

/** A setting matters only while another one has one of values. */
export interface Requirement {
  key: string;
  values: SettingValue[];
}

/** The member of a family a setting is about (an agent's permission
 * mode): its key is the family's, a dot and id. */
export interface SettingEntity {
  kind: 'agent' | 'usageProvider';
  id: string;
}

export interface SettingDef {
  key: string;
  type: SettingType;
  default: SettingValue;
  enum?: string[];
  min?: number;
  max?: number;
  integer?: boolean;
  /** What a stepper adds (1 when absent). */
  step?: number;
  item?: SettingType;
  length?: number;
  /** The values offered for a list of strings; others can be added. */
  options?: string[];
  owner?: 'ui' | 'backend';
  /** Only the hub's administrators may change it (remote.*). */
  admin?: boolean;
  /** A string of several lines, edited in a text area. */
  multiline?: boolean;
  scope: 'app' | 'machine' | 'remote-machine';
  section: string;
  /** A heading within the section. */
  group?: string;
  order: number;
  flag?: string;
  /** What it needs of other settings to matter. */
  requires?: Requirement[];
  /** When a change applies, if not at once. */
  effect?: SettingEffect;
  /** Listed last on its page, folded. */
  advanced?: boolean;
  entity?: SettingEntity;
  /** An enum's vocabulary: its words are vocab.<vocab>.<value>. */
  vocab?: string;
  /** An enum's control, when its vocabulary does not decide it. */
  control?: 'segmented' | 'select';
  /** Its set of options grows (languages, fonts, providers, values from
   * data): chosen from a dropdown however few it has (helpers enumControl). */
  growing?: boolean;
  /** The setting an enum's "inherit" value follows. */
  inheritsFrom?: string;
  /** What other settings an enum's values need. */
  optionRequires?: Record<string, Requirement[]>;
  /** A number setting its value may not exceed (the hub refuses more). */
  atMost?: string;
}

export interface SettingState {
  value: SettingValue;
  source: 'default' | 'global' | 'machine' | 'flag';
  machines?: Record<string, SettingValue>;
  locked?: boolean;
}

export interface SettingProblem {
  key?: string;
  machine?: string;
  code: string;
  detail?: string;
}

/** The areas of the settings' navigation, in their order (backend
 * settings/define.ts DOMAINS). */
export const SETTINGS_DOMAINS = ['general', 'terminal', 'ai', 'plugins', 'remote', 'system'] as const;
export type SettingsDomainId = (typeof SETTINGS_DOMAINS)[number];

export interface Section {
  id: string;
  /** Its place among the pages of its domain. */
  order: number;
  /** The navigation's area it is in (absent from a hub of an earlier
   * release: the build's registry says, else plugins for a plugin's
   * section and general otherwise). */
  domain?: SettingsDomainId;
  /** The plugin it belongs to (plugins/api.ts): its page says when the
   * plugin is off. */
  plugin?: string;
}

/** The kind of client reported by the hub. */
export type Client = 'remote' | 'desktop';

interface SettingsStore {
  loaded: boolean;
  sections: Section[];
  defs: SettingDef[];
  values: Record<string, SettingState>;
  problems: SettingProblem[];
  viewOnly: boolean;
  /** The user's level on the hub (admin changes the AI providers' endpoints and keys). */
  level: Level;
  file: string;
  /** The local UI settings file path (differs from `file` when connected to a remote Hub). */
  uiFile: string;
  client: Client;
}

/** The built-in defaults: what the UI uses before the hub answers. */
export const builtinDefaults = registry.settings as Record<string, SettingValue>;

/** Static owner map from the same build's registry (`'ui'` vs `'backend'`),
 * used as fallback before `/api/ui/settings` or `/api/backend/settings` load
 * so remote `/ws` pushes can never overwrite local UI settings. */
export const builtinSettingOwners = registry.settingOwners as Record<string, 'ui' | 'backend'>;

/** What the UIs need to render each built-in setting beyond its type
 * (requirements, vocabulary…), for a hub of an earlier release that does
 * not send it with the definitions. */
export const builtinSettingHints = (registry as { settingHints?: Record<string, Partial<SettingDef>> }).settingHints ?? {};

/** Where the build's sections are in the navigation (registry.json
 * "sections"), for a hub of an earlier release that does not say. */
export const builtinSectionPlacement =
  (registry as { sections?: Record<string, { domain: SettingsDomainId; order: number }> }).sections ?? {};

/** A section from the hub, placed as the build's registry says when the
 * hub does not (its order then was another scheme's too). */
export function placedSection(s: Section): Section {
  const p = s.domain ? undefined : builtinSectionPlacement[s.id];
  return p ? { ...s, domain: p.domain, order: p.order } : s;
}

/** A definition from the hub, completed with the build's hints. */
function withHints(d: SettingDef): SettingDef {
  const h = builtinSettingHints[d.key];
  return h ? { ...h, ...d } : d;
}

function lookupOwner(key: string, defsByKey: ReadonlyMap<string, 'ui' | 'backend' | undefined>): 'ui' | 'backend' | undefined {
  return defsByKey.get(key) ?? builtinSettingOwners[key];
}

function defaultValues(): Record<string, SettingState> {
  const out: Record<string, SettingState> = {};
  for (const [k, v] of Object.entries(builtinDefaults)) out[k] = { value: v, source: 'default' };
  return out;
}

export const useSettings = create<SettingsStore>(() => ({
  loaded: false,
  sections: [],
  defs: [],
  values: defaultValues(),
  problems: [],
  viewOnly: false,
  level: 'operate',
  file: '',
  uiFile: '',
  client: 'desktop',
}));

/** A setting's global value: the hub's, else the built-in default. */
export function settingValue(key: string): SettingValue | undefined {
  return useSettings.getState().values[key]?.value ?? builtinDefaults[key];
}

/** Applies a "settings" push (or a change's reply): every value and the problems.
 * In remote mode, `owner` restricts updates to either `'ui'` (local built-in Hub)
 * or `'backend'` (remote Hub) keys so the two halves never clobber each other. */
export function applySettings(m: { values?: unknown; problems?: unknown }, owner?: 'ui' | 'backend') {
  if (!m.values || typeof m.values !== 'object') return;
  const incoming = m.values as Record<string, SettingState>;
  const incomingProblems = Array.isArray(m.problems) ? (m.problems as SettingProblem[]) : [];
  if (!owner) {
    useSettings.setState({
      values: incoming,
      problems: incomingProblems,
    });
    return;
  }
  const prev = useSettings.getState();
  const defsByKey = new Map(prev.defs.map((d) => [d.key, d.owner]));
  const nextValues: Record<string, SettingState> = { ...prev.values };
  for (const [k, v] of Object.entries(incoming)) {
    const defOwner = lookupOwner(k, defsByKey);
    if (defOwner === undefined || defOwner === owner) nextValues[k] = v;
  }
  const keepProblems = prev.problems.filter((p) => {
    const pOwner = p.key ? (lookupOwner(p.key, defsByKey) ?? 'backend') : undefined;
    return pOwner !== undefined && pOwner !== owner;
  });
  useSettings.setState({
    values: nextValues,
    problems: [...keepProblems, ...incomingProblems],
  });
}

function mergeSections(a: Section[], b: Section[]): Section[] {
  const byId = new Map<string, Section>();
  for (const s of [...a, ...b]) {
    if (!byId.has(s.id)) byId.set(s.id, placedSection(s));
  }
  return [...byId.values()].sort((x, y) => x.order - y.order);
}

/** Reads the definitions and values. In remote mode, reads UI-owned settings
 * from the local built-in Hub (`/api/ui/settings`) and backend-owned settings
 * from the remote Hub (`/api/backend/settings`) in parallel and merges them.
 * Applies partial UI results immediately so theme/locale render, never promotes
 * local `ui.level` to backend `level`/`viewOnly`, and returns `true` only once
 * BOTH halves have loaded so `retryFailedBootstrap()` retries until the remote
 * Hub connects. */
export async function loadSettings(): Promise<boolean> {
  if (hostCaps().mode === 'remote') {
    const readJson = async (url: string) => {
      try {
        const r = await fetch(url);
        return r.ok ? await r.json() : null;
      } catch {
        return null;
      }
    };
    const [ui, be] = await Promise.all([readJson('/api/ui/settings'), readJson('/api/backend/settings')]);
    if (!ui && !be) return false;
    const prev = useSettings.getState();
    const prevHadBackend = prev.defs.some((d) => (d.owner ?? builtinSettingOwners[d.key]) === 'backend');
    const uiDefs: SettingDef[] = ui ? (ui.definitions ?? []) : prev.defs.filter((d) => (d.owner ?? builtinSettingOwners[d.key]) === 'ui');
    const beDefs: SettingDef[] = be
      ? (be.definitions ?? [])
      : prev.defs.filter((d) => (d.owner ?? builtinSettingOwners[d.key]) === 'backend');
    const defs: SettingDef[] = [...uiDefs, ...beDefs].map(withHints);
    const defsByKey = new Map(defs.map((d) => [d.key, d.owner]));

    const sections = mergeSections(ui ? (ui.sections ?? []) : prev.sections, be ? (be.sections ?? []) : prev.sections);

    const values: Record<string, SettingState> = { ...prev.values };
    if (be?.values && typeof be.values === 'object') {
      for (const [k, v] of Object.entries(be.values as Record<string, SettingState>)) {
        const o = lookupOwner(k, defsByKey);
        if (o === undefined || o === 'backend') values[k] = v;
      }
    }
    if (ui?.values && typeof ui.values === 'object') {
      for (const [k, v] of Object.entries(ui.values as Record<string, SettingState>)) {
        const o = lookupOwner(k, defsByKey);
        if (o === undefined || o === 'ui') values[k] = v;
      }
    }

    const uiProblems: SettingProblem[] = ui
      ? (ui.problems ?? [])
      : prev.problems.filter((p) => (p.key ? lookupOwner(p.key, defsByKey) : undefined) === 'ui');
    const beProblems: SettingProblem[] = be
      ? (be.problems ?? [])
      : prev.problems.filter((p) => (p.key ? lookupOwner(p.key, defsByKey) : undefined) !== 'ui');
    const problems: SettingProblem[] = [...uiProblems, ...beProblems];

    // Never promote local built-in Hub's `ui.level` (`admin`) to remote backend authorization.
    const nextLevel: Level = be
      ? be.level === 'admin' || be.level === 'operate'
        ? be.level
        : 'view'
      : prevHadBackend
        ? prev.level
        : 'view';
    const nextViewOnly = be ? !canOperate(be.level) : prevHadBackend ? prev.viewOnly : true;

    useSettings.setState({
      loaded: true,
      sections,
      defs,
      values,
      problems,
      viewOnly: nextViewOnly,
      level: nextLevel,
      file: be?.file ?? (prevHadBackend ? prev.file : (ui?.file ?? '')),
      uiFile: ui?.file ?? prev.uiFile,
      client: ui?.client === 'desktop' ? 'desktop' : be?.client === 'desktop' ? 'desktop' : prev.client,
    });
    return Boolean(ui && be);
  }
  try {
    const r = await fetch('/api/settings');
    if (!r.ok) return false;
    const j = await r.json();
    useSettings.setState({
      loaded: true,
      sections: ((j.sections ?? []) as Section[]).map(placedSection),
      defs: ((j.definitions ?? []) as SettingDef[]).map(withHints),
      viewOnly: !canOperate(j.level),
      level: j.level === 'admin' || j.level === 'operate' ? j.level : 'view',
      file: j.file ?? '',
      uiFile: j.file ?? '',
      client: j.client === 'desktop' ? 'desktop' : 'remote',
    });
    applySettings(j);
    return true;
  } catch {
    return false;
  }
}

/** Where the settings' and keybindings' failure codes have texts of their
 * own (settings.error.<code>), before the common ones. */
export const SETTINGS_ERRORS = 'settings.error';

/** A failed change as the dialog shows it: the text of its code, and the
 * detail the hub gives (the OS error of a failed save, the rules a
 * keybindings file refuses), which says the user's own file. */
export function settingsFailure(r: Response, j: AnswerBody, withDetail: (code: string) => boolean): string {
  const code = failureCode(r, j);
  const raw = withDetail(code) && typeof j.detail === 'string' ? j.detail : '';
  const detail = code === 'invalid' && raw ? invalidWhy(raw) : raw;
  return codeText(code, SETTINGS_ERRORS) + (detail ? `: ${detail}` : '');
}

/** Why the hub refused a value ("invalid value: <key>: <why>"), in the
 * UI's words where the reason is one of the setting types' own. */
export function invalidWhy(detail: string): string {
  const why = detail.replace(/^invalid value: [^:]+: /, '');
  const range = /^must be between (\S+) and (\S+)$/.exec(why);
  if (range) return t('settings.why.range', { min: range[1], max: range[2] });
  if (why === 'must be a whole number') return t('settings.why.integer');
  if (why === 'must be a number' || why === 'must be a finite number') return t('settings.why.number');
  if (why === 'contains control characters or is too long') return t('settings.why.text');
  if (why === 'must be a color #rrggbb') return t('settings.why.color');
  const bound = /^must be at (most|least) (\S+) \((\S+)\)$/.exec(why);
  if (bound) {
    const setting = hasMessage(`settings.${bound[2]}`) ? t(`settings.${bound[2]}` as MessageKey) : bound[2]!;
    return t(bound[1] === 'most' ? 'settings.why.atMost' : 'settings.why.atLeast', { setting, value: bound[3] });
  }
  return why;
}

/** Sends a change; on failure the values shown before it come back (unless
 * something else changed them meanwhile). */
async function change(
  method: 'PUT' | 'DELETE',
  url: string,
  body?: unknown,
  before?: SettingsStore['values'],
  owner?: 'ui' | 'backend',
): Promise<string | undefined> {
  const shown = useSettings.getState().values;
  const restore = () => {
    if (before && useSettings.getState().values === shown) useSettings.setState({ values: before });
  };
  try {
    const r = await request(url, jsonInit(method, body));
    const j = await jsonBody(r);
    if (!r.ok) {
      restore();
      return settingsFailure(r, j, (code) => code === 'save' || code === 'invalid');
    }
    applySettings(j as { values?: unknown }, owner);
    return undefined;
  } catch (e) {
    restore();
    return codeText(e instanceof ApiError ? e.code : ClientCode.Network, SETTINGS_ERRORS);
  }
}

function remoteOwnerFor(key: string): 'ui' | 'backend' {
  const def = useSettings.getState().defs.find((d) => d.key === key);
  const owner = def?.owner ?? builtinSettingOwners[key];
  return owner === 'ui' ? 'ui' : 'backend';
}

/** Saves a value, globally or as a machine's own; resolves to an error
 * message, or undefined. A global value shows at once and is replaced by
 * the hub's answer. */
export function setSetting(key: string, value: SettingValue, machine?: string): Promise<string | undefined> {
  const s = useSettings.getState();
  const cur = s.values[key];
  if (!machine && !cur?.locked) {
    useSettings.setState({ values: { ...s.values, [key]: { ...(cur ?? { source: 'global' }), value, source: 'global' } } });
  }
  // A machine's own value shows at once too, rather than snapping back
  // until the hub answers.
  if (machine && cur) {
    useSettings.setState({ values: { ...s.values, [key]: { ...cur, machines: { ...cur.machines, [machine]: value } } } });
  }
  if (hostCaps().mode === 'remote') {
    const owner = remoteOwnerFor(key);
    const endpoint = owner === 'ui' ? '/api/ui/settings' : '/api/backend/settings';
    return change('PUT', endpoint, { key, value, machine: machine || undefined }, s.values, owner);
  }
  return change('PUT', '/api/settings', { key, value, machine: machine || undefined }, s.values);
}

/** Removes the keys of the settings file no setting has; the error's
 * text, if any. In remote mode, cleans both the local UI settings file and
 * the remote Hub settings file. */
export async function removeUnknownSettings(): Promise<string | undefined> {
  if (hostCaps().mode === 'remote') {
    const [uiErr, beErr] = await Promise.all([
      change('DELETE', '/api/ui/settings/unknown', undefined, undefined, 'ui'),
      change('DELETE', '/api/backend/settings/unknown', undefined, undefined, 'backend'),
    ]);
    return uiErr ?? beErr;
  }
  return change('DELETE', '/api/settings/unknown');
}

/** Removes a value: the global one goes back to the default, a machine's
 * own to the global value. */
export function resetSetting(key: string, machine?: string): Promise<string | undefined> {
  const q = new URLSearchParams({ key });
  if (machine) q.set('machine', machine);
  const s = useSettings.getState();
  const cur = s.values[key];
  if (machine && cur?.machines && machine in cur.machines) {
    const machines = { ...cur.machines };
    delete machines[machine];
    useSettings.setState({ values: { ...s.values, [key]: { ...cur, machines } } });
  }
  if (hostCaps().mode === 'remote') {
    const owner = remoteOwnerFor(key);
    const endpoint = owner === 'ui' ? `/api/ui/settings?${q}` : `/api/backend/settings?${q}`;
    return change('DELETE', endpoint, undefined, s.values, owner);
  }
  return change('DELETE', `/api/settings?${q}`, undefined, s.values);
}
