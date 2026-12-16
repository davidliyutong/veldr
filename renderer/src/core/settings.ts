// @state effective-settings | Hub and optional machine | settings pushes or scope changes | request current definitions and values | discard derived values only | Hub settings and UI preferences
// @state-input server-settings | The local UI and the selected hub supply distinct owners
// The settings of the hub and of the user interfaces (backend/kernel/config/settings):
// definitions and values from GET /api/settings, kept current by the hub's
// "settings" pushes on /ws, changed with PUT and DELETE. The settings tab
// renders itself from the definitions; prefs.ts reads the values the UI
// uses. Until the hub answers, the defaults of spec/generated/registry.json
// apply (the same build's registry).

import type { MachineState } from '../lib/machine';
import { create } from 'zustand';
import * as z from 'zod/mini';
import registry from '../../../spec/generated/registry.json';
import { latestLoad } from '../lib/listReader';
import { hostCaps } from '../host';
import {
  ApiError,
  ClientCode,
  codeText,
  failureCode,
  isUnconfirmedCode,
  isUnconfirmedWrite,
  jsonBody,
  jsonInit,
  request,
  type AnswerBody,
} from '../lib/api';
import { hasMessage, t, type MessageKey } from '../i18n';

import type {
  SettingDefinition,
  SettingHints,
  SettingState,
  SettingValue,
  SettingOwner as Owner,
  Scope,
  Section,
  Domain as SettingsDomainId,
} from '@workspace/hub-contract/settings';
export {
  DOMAINS as SETTINGS_DOMAINS,
  type Domain as SettingsDomainId,
  type Section,
  type SettingType,
  type SettingState,
  type SettingValue,
  type Effect as SettingEffect,
  type Requirement,
  type Entity as SettingEntity,
} from '@workspace/hub-contract/settings';

// Definitions from older hubs can omit the owner. The local registry fills it in.
export type SettingDef = SettingDefinition | (Omit<SettingDefinition, 'owner' | 'scope'> & { owner?: undefined; scope: Scope });
const valueSchema: z.ZodMiniType<SettingValue> = z.union([z.boolean(), z.number(), z.string(), z.array(z.string())]);

/** Whether a machine can have its own value of a setting. */
export function machineScoped(d: Pick<SettingDef, 'scope'>, m: Pick<MachineState, 'kind'>): boolean {
  return d.scope === 'machine' || (d.scope === 'remote-machine' && m.kind === 'ssh');
}

export interface SettingProblem {
  token?: string;
  key?: string;
  machine?: string;
  code: string;
  detail?: string;
}

/** The kind of client reported by the hub. */
export type Client = 'remote' | 'desktop';

interface SettingsStore {
  loaded: boolean;
  sections: Section[];
  defs: SettingDef[];
  values: Record<string, SettingState>;
  problems: SettingProblem[];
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
export const builtinSettingOwners = registry.settingOwners as Record<string, Owner>;

/** What the UIs need to render each built-in setting beyond its type
 * (requirements, vocabulary…), for a hub of an earlier release that does
 * not send it with the definitions. */
export const builtinSettingHints = (registry as { settingHints?: Record<string, SettingHints> }).settingHints ?? {};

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

function lookupOwner(key: string, defsByKey: ReadonlyMap<string, Owner | undefined>): Owner | undefined {
  return defsByKey.get(key) ?? builtinSettingOwners[key];
}

// Unknown keys have no definition on this Hub. A local desktop may
// recognize the spelling, but that cannot change ownership of the issue.
function problemOwner(problem: SettingProblem, defs: ReadonlyMap<string, Owner | undefined>) {
  if (problem.code === 'unknown') return 'backend';
  return problem.key ? (lookupOwner(problem.key, defs) ?? 'backend') : undefined;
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
  file: '',
  uiFile: '',
  client: 'desktop',
}));

/** Labels can be needed before definitions arrive or with only part of the metadata. */
export function defOf(key: string): Partial<SettingDef> | undefined {
  const def = useSettings.getState().defs.find((d) => d.key === key);
  return def ? withHints(def) : builtinSettingHints[key];
}

/** A setting's global value: the hub's, else the built-in default. */
export function settingValue(key: string): SettingValue | undefined {
  return useSettings.getState().values[key]?.value ?? builtinDefaults[key];
}

// Write replies include the entire file. Overlapping writers cannot order
// those snapshots from response arrival times. Reconcile once they settle.
const channel = () => ({ pending: 0, revision: 0, refresh: false, keys: new Set<string>() });
const channels = { ui: channel(), backend: channel(), combined: channel() };
function published(owner?: Owner) {
  channels.combined.revision++;
  if (owner !== 'ui') channels.backend.revision++;
  if (owner !== 'backend') channels.ui.revision++;
}
function snapshot(m: unknown): m is { values: Record<string, SettingState>; problems?: unknown; applied?: unknown } {
  return !!m && typeof m === 'object' && 'values' in m && !!m.values && typeof m.values === 'object' && !Array.isArray(m.values);
}
// A successful write may have been normalized by the owner. Its
// snapshot must still describe the setting the control just changed.
function hasSetting(values: Record<string, SettingState>, key: string) {
  if (!Object.hasOwn(values, key)) return false;
  const row = values[key];
  if (!row || typeof row !== 'object' || !Object.hasOwn(row, 'value')) return false;
  return valueSchema.safeParse(row.value).success;
}
async function reconcile(owner: Owner | undefined, keys: readonly string[]) {
  const state = channels[owner ?? 'combined'];
  const revision = state.revision;
  try {
    const r = await request(owner ? `/api/${owner}/settings` : '/api/settings', { cache: 'no-store', signal: AbortSignal.timeout(10000) });
    if (!r.ok) return;
    const body = await jsonBody(r);
    if (state.revision === revision && !state.pending && snapshot(body) && keys.every((key) => hasSetting(body.values, key)))
      applySettings(body, owner);
  } catch {
    // A disconnected client receives another snapshot on reconnect.
  }
}

/** Applies a "settings" push (or a change's reply): every value and the problems.
 * In remote mode, `owner` restricts updates to either `'ui'` (local built-in Hub)
 * or `'backend'` (remote Hub) keys so the two halves never clobber each other. */
export function applySettings(m: { values?: unknown; problems?: unknown }, owner?: Owner) {
  if (!snapshot(m)) return;
  published(owner);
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
    const pOwner = problemOwner(p, defsByKey);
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
 * Apply local UI settings immediately. Retry until both halves have loaded. */
export const loadSettings = latestLoad(async (signal) => {
  const start = { ui: channels.ui.revision, backend: channels.backend.revision, combined: channels.combined.revision };
  if (hostCaps().mode === 'remote') {
    const readJson = async (url: string) => {
      try {
        const r = await fetch(url, { signal });
        return r.ok ? await r.json() : null;
      } catch {
        return null;
      }
    };
    const [ui, be] = await Promise.all([readJson('/api/ui/settings'), readJson('/api/backend/settings')]);
    if (signal.aborted || (!ui && !be)) return false;
    const prev = useSettings.getState();
    const prevHadBackend = prev.defs.some((d) => (d.owner ?? builtinSettingOwners[d.key]) === 'backend');
    const uiDefs: SettingDef[] = ui ? (ui.definitions ?? []) : prev.defs.filter((d) => (d.owner ?? builtinSettingOwners[d.key]) === 'ui');
    const beDefs: SettingDef[] = be
      ? (be.definitions ?? [])
      : prev.defs.filter((d) => (d.owner ?? builtinSettingOwners[d.key]) === 'backend');
    const defs: SettingDef[] = [...uiDefs, ...beDefs].map(withHints);
    const defsByKey = new Map(defs.map((d) => [d.key, d.owner]));

    const sections = mergeSections(ui ? (ui.sections ?? []) : prev.sections, be ? (be.sections ?? []) : prev.sections);

    const freshUi = start.ui === channels.ui.revision && !channels.ui.pending;
    const freshBe = start.backend === channels.backend.revision && !channels.backend.pending;
    const values: Record<string, SettingState> = { ...prev.values };
    if (freshBe && be?.values && typeof be.values === 'object') {
      for (const [k, v] of Object.entries(be.values as Record<string, SettingState>)) {
        const o = lookupOwner(k, defsByKey);
        if (o === undefined || o === 'backend') values[k] = v;
      }
    }
    if (freshUi && ui?.values && typeof ui.values === 'object') {
      for (const [k, v] of Object.entries(ui.values as Record<string, SettingState>)) {
        const o = lookupOwner(k, defsByKey);
        if (o === undefined || o === 'ui') values[k] = v;
      }
    }

    const uiProblems: SettingProblem[] =
      ui && freshUi ? (ui.problems ?? []) : prev.problems.filter((p) => problemOwner(p, defsByKey) === 'ui');
    const beProblems: SettingProblem[] =
      be && freshBe ? (be.problems ?? []) : prev.problems.filter((p) => problemOwner(p, defsByKey) !== 'ui');
    const problems: SettingProblem[] = [...uiProblems, ...beProblems];

    if (freshUi && ui) published('ui');
    if (freshBe && be) published('backend');
    useSettings.setState({
      loaded: true,
      sections,
      defs,
      values,
      problems,
      file: be?.file ?? (prevHadBackend ? prev.file : (ui?.file ?? '')),
      uiFile: ui?.file ?? prev.uiFile,
      client: ui?.client === 'desktop' ? 'desktop' : be?.client === 'desktop' ? 'desktop' : prev.client,
    });
    return Boolean(ui && be);
  }
  try {
    const r = await fetch('/api/settings', { signal });
    if (!r.ok) return false;
    const j = await r.json();
    if (signal.aborted) return false;
    useSettings.setState({
      loaded: true,
      sections: ((j.sections ?? []) as Section[]).map(placedSection),
      defs: ((j.definitions ?? []) as SettingDef[]).map(withHints),
      file: j.file ?? '',
      uiFile: j.file ?? '',
      client: j.client === 'desktop' ? 'desktop' : 'remote',
    });
    if (!signal.aborted && start.combined === channels.combined.revision && !channels.combined.pending) applySettings(j);
    return true;
  } catch {
    return false;
  }
});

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

interface GlobalEdit {
  key: string;
  source: 'default' | 'global';
  expected: SettingValue;
  value: SettingValue | null;
  overrides?: Record<string, SettingValue>;
}

function matchesOverrides(expected: GlobalEdit['overrides'], actual: SettingState['machines']) {
  if (actual === undefined) return !expected || Object.keys(expected).length === 0;
  if (!actual || typeof actual !== 'object' || Array.isArray(actual)) return false;
  const entries = Object.entries(expected ?? {});
  return (
    Object.keys(actual).length === entries.length &&
    entries.every(([id, value]) => Object.hasOwn(actual, id) && JSON.stringify(actual[id]) === JSON.stringify(value))
  );
}

type ConditionalEdit =
  | { kind: 'app'; body: GlobalEdit; fallback: SettingValue }
  | { kind: 'global'; owner: Owner; body: GlobalEdit; fallback: SettingValue }
  | { kind: 'machine'; body: MachineEdit };
type SettingsChange =
  | ConditionalEdit
  | { kind: 'set'; body: { key: string; value: SettingValue }; before: SettingsStore['values'] }
  | { kind: 'reset'; key: string }
  | { kind: 'removeUnknown'; body: { entries: string[] } };

const machineReceipt = z.object({ key: z.string(), machine: z.string(), scope: z.exactOptional(z.never()) });
const globalReceipt = z.object({ key: z.string(), scope: z.enum(['app', 'global']), machine: z.exactOptional(z.never()) });
const sameValue = (a: SettingValue | undefined, b: SettingValue) => JSON.stringify(a) === JSON.stringify(b);

function confirmed(edit: ConditionalEdit, receipt: unknown, row: SettingState) {
  if (edit.kind === 'machine') {
    const { key, machine, value, inherited } = edit.body;
    const applied = machineReceipt.safeParse(receipt).data;
    if (!applied || applied.key !== key || applied.machine !== machine) return false;
    const own = row.machines;
    if (own !== undefined && (!own || typeof own !== 'object' || Array.isArray(own))) return false;
    const present = Object.hasOwn(own ?? {}, machine);
    return value === null
      ? !present && (inherited === undefined || sameValue(row.value, inherited))
      : present && sameValue(own?.[machine], value);
  }
  const { key, source, expected, value, overrides } = edit.body;
  const applied = globalReceipt.safeParse(receipt).data;
  const origin = value === null ? 'default' : sameValue(expected, value) ? source : 'global';
  return (
    applied?.key === key &&
    applied.scope === edit.kind &&
    row.source === origin &&
    sameValue(row.value, value ?? edit.fallback) &&
    matchesOverrides(overrides, row.machines)
  );
}

// The operation determines the route and which part of its reply can be
// published. A combined local file still has just one writer and recovery read.
function destination(edit: SettingsChange, remote: boolean): { url: string; owner?: Owner } {
  switch (edit.kind) {
    case 'machine':
      return { url: '/api/backend/settings/machine', owner: 'backend' };
    case 'app':
      return { url: '/api/settings/application' };
    case 'global':
      return { url: `/api/${edit.owner}/settings/global`, owner: edit.owner };
    case 'removeUnknown':
      return { url: '/api/backend/settings/unknown', owner: 'backend' };
    case 'reset':
    case 'set': {
      const key = edit.kind === 'reset' ? edit.key : edit.body.key;
      const owner = remote ? remoteOwnerFor(key) : undefined;
      const path = owner ? `/api/${owner}/settings` : '/api/settings';
      return { url: edit.kind === 'reset' ? path + '?' + new URLSearchParams({ key }) : path, owner };
    }
  }
}

async function change(edit: SettingsChange): Promise<string | undefined> {
  const remote = hostCaps().mode === 'remote';
  const { url, owner: replyOwner } = destination(edit, remote);
  const owner = remote ? replyOwner : undefined;
  const body = 'body' in edit ? edit.body : undefined;
  const key = edit.kind === 'reset' ? edit.key : edit.kind === 'removeUnknown' ? undefined : edit.body.key;
  const before = edit.kind === 'set' ? edit.before : undefined;
  const comparison = edit.kind === 'machine' || edit.kind === 'app' || edit.kind === 'global' ? edit : undefined;
  const checked = comparison !== undefined || edit.kind === 'removeUnknown';
  const state = channels[owner ?? 'combined'];
  if (key !== undefined) state.keys.add(key);
  state.pending++;
  if (state.pending > 1) state.refresh = true;
  const revision = ++state.revision;
  const shown = useSettings.getState().values;
  const restore = () => {
    if (before && useSettings.getState().values === shown) useSettings.setState({ values: before });
    else if (before && state.revision === revision) state.refresh = true;
  };
  const uncertain = () => {
    restore();
    state.refresh = true;
    return t('settings.error.unconfirmed');
  };
  try {
    const r = await request(url, jsonInit(body ? 'PUT' : 'DELETE', body));
    const j = await jsonBody(r);
    if (!r.ok) {
      const code = failureCode(r, j ?? {});
      if (isUnconfirmedCode(code)) return uncertain();
      if (checked && code === 'conflict') state.refresh = true;
      if (checked && (code === 'not_found' || code === 'http_404' || code === 'http_405')) return t('settings.error.compareUnsupported');
      restore();
      return settingsFailure(r, j ?? {}, (code) => code === 'save' || code === 'invalid');
    }
    if (!snapshot(j) || (key !== undefined && !hasSetting(j.values, key))) return uncertain();
    if (
      edit.kind === 'removeUnknown' &&
      (cleanupReceipt.safeParse(j.applied).data?.removed !== edit.body.entries.length ||
        !Array.isArray(j.problems) ||
        j.problems.some((p) => p?.code === 'unknown'))
    )
      return uncertain();
    if (comparison && !confirmed(comparison, j.applied, j.values[comparison.body.key])) return uncertain();
    if (!state.refresh && revision === state.revision) applySettings(j, replyOwner);
    return undefined;
  } catch (e) {
    if (isUnconfirmedWrite(e)) return uncertain();
    restore();
    return codeText(e instanceof ApiError ? e.code : ClientCode.Network, SETTINGS_ERRORS);
  } finally {
    state.pending--;
    state.revision++;
    if (!state.pending) {
      const keys = [...state.keys];
      state.keys.clear();
      if (state.refresh) {
        state.refresh = false;
        await reconcile(owner, keys);
      }
    }
  }
}

function remoteOwnerFor(key: string): Owner {
  const def = useSettings.getState().defs.find((d) => d.key === key);
  const owner = def?.owner ?? builtinSettingOwners[key];
  return owner === 'ui' ? 'ui' : 'backend';
}

// Compare the exact row shown to the user, including which machines
// inherit it. An older owner must not receive an unconditional retry.
export async function compareGlobalSetting(key: string, seen: SettingState, value: SettingValue | null) {
  const settings = useSettings.getState();
  const def = settings.defs.find((d) => d.key === key);
  if (!def || settings.values[key] !== seen || (seen.source !== 'default' && seen.source !== 'global')) return t('settings.error.conflict');
  const body: GlobalEdit = { key, source: seen.source, expected: seen.value, value };
  if (hostCaps().mode !== 'remote' && def.scope === 'app') return change({ kind: 'app', body, fallback: def.default });
  if (def.scope !== 'app') body.overrides = seen.machines ?? {};
  return change({ kind: 'global', owner: remoteOwnerFor(key), body, fallback: def.default });
}

/** Ordinary global edits display immediately. Switches that activate
 * external work use compareGlobalSetting and wait for the owner. */
export function setSetting(key: string, value: SettingValue, machine?: string): Promise<string | undefined> {
  if (machine === '') return Promise.resolve(t('settings.error.scope'));
  const s = useSettings.getState();
  const cur = s.values[key];
  if (machine) return editMachineSetting(key, machine, cur, value);
  const before = s.values;
  if (!cur?.locked) {
    useSettings.setState({ values: { ...s.values, [key]: { ...(cur ?? { source: 'global' }), value, source: 'global' } } });
  }
  return change({ kind: 'set', body: { key, value }, before });
}

const cleanupReceipt = z.object({ removed: z.int() });

// Only the backend snapshot owns unknown entries. The local UI file of a
// paired desktop was never part of the review, even if it has the same keys.
export async function removeUnknownSettings(seen: readonly SettingProblem[]): Promise<string | undefined> {
  const entries = new Set<string>();
  for (const p of seen) {
    if (p.code !== 'unknown') continue;
    if (!p.token) return t('settings.error.compareUnsupported');
    entries.add(p.token);
  }
  const current = useSettings.getState().problems.filter((p) => p.code === 'unknown');
  if (!entries.size || entries.size !== current.length || !current.every((p) => p.token && entries.has(p.token)))
    return t('settings.error.conflict');
  return change({ kind: 'removeUnknown', body: { entries: [...entries] } });
}

interface MachineEdit {
  key: string;
  machine: string;
  expected: SettingValue | null;
  inherited?: SettingValue;
  destination?: { kind: 'local' | 'ssh'; target: string };
  value: SettingValue | null;
  from?: string;
  orphan?: true;
}

// Keep the value observed by the control, even when a menu or a text
// editor stays open across a settings push.
export function editMachineSetting(
  key: string,
  machine: string,
  seen: SettingState | undefined,
  value: SettingValue | null,
  { from, destination }: Pick<MachineEdit, 'from' | 'destination'> = {},
) {
  if (!seen) return Promise.resolve(t('settings.error.scope'));
  const expected = seen.machines?.[machine] ?? null;
  // Setting an inherited value or removing an override depends on the parent shown.
  const inherited = expected === null || value === null ? seen.value : undefined;
  return compareMachineSetting({ key, machine, expected, value, inherited, from, destination });
}

/** Comparison and undo actions cannot fall back to an unconditional write. */
export function compareMachineSetting(edit: MachineEdit) {
  if (!edit.machine || edit.from === '') return Promise.resolve(t('settings.error.scope'));
  return change({ kind: 'machine', body: edit });
}

/** Removes a value: the global one goes back to the default, a machine's
 * own to the global value. */
export function resetSetting(key: string, machine?: string): Promise<string | undefined> {
  if (machine === '') return Promise.resolve(t('settings.error.scope'));
  if (machine) return editMachineSetting(key, machine, useSettings.getState().values[key], null);
  return change({ kind: 'reset', key });
}
