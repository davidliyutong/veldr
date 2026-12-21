// @state effective-settings | Hub and optional machine | settings pushes or scope changes | request current definitions and values | discard derived values only | Hub settings and UI preferences
// @state-input server-settings | The local UI and the selected hub supply distinct owners
// The settings of the hub and of the user interfaces (backend/kernel/config/settings):
// Each owner supplies its own definitions, values and pushes. The settings tab
// renders itself from the definitions; prefs.ts reads the values the UI
// uses. Until the hub answers, the defaults of spec/generated/registry.json
// apply (the same build's registry).

import type { MachineState } from '../lib/machine';
import { create } from 'zustand';
import * as z from 'zod/mini';
import registry from '../../../spec/generated/registry.json';
import { latestLoad } from '../lib/listReader';
import { DEFS_HEADER } from '@workspace/hub-contract/settings';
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

export type SettingDef = SettingDefinition;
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
  catalog: Partial<Record<Owner, { sections: Section[]; defsRev: number }>>;
  issues: Record<Owner, SettingProblem[]>;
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

/** Presentation metadata for the first render and pages contributed by the UI alone. */
export const builtinSettingHints = registry.settingHints as Record<string, SettingHints>;
export const builtinSectionPlacement = registry.sections as Record<string, { domain: SettingsDomainId; order: number }>;

function defaultValues(): Record<string, SettingState> {
  const out: Record<string, SettingState> = {};
  for (const [k, v] of Object.entries(builtinDefaults)) out[k] = { value: v, source: 'default' };
  return out;
}

export const useSettings = create<SettingsStore>(() => ({
  loaded: false,
  catalog: {},
  issues: { ui: [], backend: [] },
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
  return def ?? (useSettings.getState().catalog[ownerOf(key)] ? undefined : builtinSettingHints[key]);
}

/** A setting's global value: the hub's, else the built-in default. */
export function settingValue(key: string): SettingValue | undefined {
  const { values, catalog } = useSettings.getState();
  return values[key]?.value ?? (catalog[ownerOf(key)] ? undefined : builtinDefaults[key]);
}

// Each socket owns an independent definition version and write barrier.
// An answer captured on a previous connection cannot update its replacement.
const channel = () => ({ pending: 0, revision: 0, version: undefined as number | undefined, refresh: false, keys: new Set<string>() });
const channels = { ui: channel(), backend: channel() };

export function disconnectSettings(owner: Owner) {
  channels[owner] = channel();
}

interface Snapshot {
  defsRev: number;
  values: Record<string, SettingState>;
  applied?: unknown;
  problems?: SettingProblem[];
  sections?: Section[];
  definitions?: SettingDefinition[];
  file?: string;
  client?: Client;
}

function snapshot(m: unknown): m is Snapshot {
  return (
    !!m &&
    typeof m === 'object' &&
    'values' in m &&
    !!m.values &&
    typeof m.values === 'object' &&
    !Array.isArray(m.values) &&
    'defsRev' in m &&
    typeof m.defsRev === 'number' &&
    Number.isSafeInteger(m.defsRev) &&
    m.defsRev >= 0
  );
}

function hasSetting(values: Record<string, SettingState>, key: string) {
  if (!Object.hasOwn(values, key)) return false;
  const row = values[key];
  return !!row && typeof row === 'object' && Object.hasOwn(row, 'value') && valueSchema.safeParse(row.value).success;
}

function ownerOf(key: string, defs = useSettings.getState().defs): Owner {
  return defs.find((d) => d.key === key)?.owner ?? builtinSettingOwners[key] ?? 'backend';
}

function publish(m: Snapshot, owner: Owner, metadataOnly = false) {
  const state = channels[owner];
  if (state.version !== undefined && m.defsRev < state.version) return false;
  const prev = useSettings.getState();
  const other = owner === 'ui' ? 'backend' : 'ui';
  const received = Array.isArray(m.definitions) ? m.definitions : undefined;
  if (!received && state.version !== undefined && m.defsRev > state.version) {
    void loadOwner[owner]();
    return false;
  }
  const known = prev.catalog[owner];
  const definitions = received?.filter((d) => d.owner === owner && (!builtinSettingOwners[d.key] || builtinSettingOwners[d.key] === owner));
  const retained = prev.defs.filter((d) => d.owner !== owner);
  const defs = definitions ? [...retained, ...definitions] : prev.defs;
  const allowed = definitions || known ? new Set(defs.filter((d) => d.owner === owner).map((d) => d.key)) : undefined;
  const values = { ...prev.values };
  if (definitions) {
    const old = new Map(prev.defs.map((d) => [d.key, d.owner]));
    for (const key of Object.keys(values)) {
      if ((old.get(key) ?? builtinSettingOwners[key]) === owner && !allowed!.has(key)) delete values[key];
    }
    state.version = m.defsRev;
  }
  if (!metadataOnly) {
    for (const [key, row] of Object.entries(m.values)) {
      if (allowed ? allowed.has(key) : (builtinSettingOwners[key] ?? owner) === owner) values[key] = row;
    }
  }
  const catalog = { ...prev.catalog };
  if (definitions) catalog[owner] = { sections: m.sections ?? [], defsRev: m.defsRev };
  const sections = new Map<string, Section>();
  for (const group of [catalog.ui, catalog.backend]) {
    for (const s of group?.sections ?? []) if (!sections.has(s.id)) sections.set(s.id, s);
  }
  const issues = { ...prev.issues };
  if (!metadataOnly) issues[owner] = Array.isArray(m.problems) ? m.problems : [];
  state.revision++;
  useSettings.setState({
    catalog,
    loaded: !!catalog.ui || !!catalog.backend,
    defs,
    sections: definitions ? [...sections.values()].sort((a, b) => a.order - b.order) : prev.sections,
    values,
    issues,
    problems: [...issues.ui, ...issues.backend],
    uiFile: owner === 'ui' ? (m.file ?? prev.uiFile) : prev.uiFile,
    file: owner === 'backend' || (!catalog[other] && !prev.file) ? (m.file ?? prev.file) : prev.file,
    client: owner === 'ui' || !catalog.ui ? (m.client ?? prev.client) : prev.client,
  });
  return true;
}

export function applySettings(m: unknown, owner: Owner) {
  if (snapshot(m)) publish(m, owner);
}

async function readOwner(owner: Owner, signal: AbortSignal, reconcile?: readonly string[]) {
  const state = channels[owner];
  const revision = state.revision;
  try {
    const response = await request('/api/' + owner + '/settings', { signal, cache: 'no-store' });
    if (!response.ok) return false;
    const body = await jsonBody(response);
    if (!snapshot(body) || signal.aborted || state !== channels[owner]) return false;
    const stale = state.revision !== revision || !!state.pending;
    if (
      reconcile &&
      (stale ||
        !reconcile.every(
          (key) => hasSetting(body.values, key) || (Array.isArray(body.definitions) && !body.definitions.some((d) => d.key === key)),
        ))
    )
      return false;
    return publish(body, owner, stale);
  } catch {
    return false;
  }
}

export const loadOwner = {
  ui: latestLoad((signal) => readOwner('ui', signal)),
  backend: latestLoad((signal) => readOwner('backend', signal)),
};

export async function loadSettings() {
  const loaded = await Promise.all([loadOwner.ui(), loadOwner.backend()]);
  return loaded.every(Boolean);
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

type ConditionalEdit = { kind: 'global'; owner: Owner; body: GlobalEdit; fallback: SettingValue } | { kind: 'machine'; body: MachineEdit };
type SettingsChange =
  | ConditionalEdit
  | { kind: 'set'; body: { key: string; value: SettingValue }; before: SettingsStore['values'] }
  | { kind: 'reset'; key: string }
  | { kind: 'removeUnknown'; body: { entries: string[] } };

const machineReceipt = z.object({ key: z.string(), machine: z.string(), scope: z.exactOptional(z.never()) });
const globalReceipt = z.object({ key: z.string(), scope: z.literal('global'), machine: z.exactOptional(z.never()) });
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

function destination(edit: SettingsChange): { url: string; owner: Owner } {
  switch (edit.kind) {
    case 'machine':
      return { url: '/api/backend/settings/machine', owner: 'backend' };
    case 'global':
      return { url: `/api/${edit.owner}/settings/global`, owner: edit.owner };
    case 'removeUnknown':
      return { url: '/api/backend/settings/unknown', owner: 'backend' };
    case 'reset':
    case 'set': {
      const key = edit.kind === 'reset' ? edit.key : edit.body.key;
      const owner = ownerOf(key);
      const path = '/api/' + owner + '/settings';
      return { url: edit.kind === 'reset' ? path + '?' + new URLSearchParams({ key }) : path, owner };
    }
  }
}

async function change(edit: SettingsChange): Promise<string | undefined> {
  const { url, owner } = destination(edit);
  const body = 'body' in edit ? edit.body : undefined;
  const key = edit.kind === 'reset' ? edit.key : edit.kind === 'removeUnknown' ? undefined : edit.body.key;
  const before = edit.kind === 'set' ? edit.before : undefined;
  const comparison = edit.kind === 'machine' || edit.kind === 'global' ? edit : undefined;
  const checked = comparison !== undefined || edit.kind === 'removeUnknown';
  const state = channels[owner];
  if (state.version === undefined && useSettings.getState().catalog[owner]) {
    if (before) useSettings.setState({ values: before });
    return t('settings.error.conflict');
  }
  const version = state.version ?? 0;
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
    const r = await request(url, jsonInit(body ? 'PUT' : 'DELETE', body, { [DEFS_HEADER]: String(version) }));
    const j = await jsonBody(r);
    if (channels[owner] !== state) return t('settings.error.unconfirmed');
    if (!r.ok) {
      const code = failureCode(r, j ?? {});
      if (isUnconfirmedCode(code)) return uncertain();
      if (code === 'conflict') state.refresh = true;
      if (checked && (code === 'not_found' || code === 'http_404' || code === 'http_405')) return t('settings.error.compareUnsupported');
      restore();
      return settingsFailure(r, j ?? {}, (code) => code === 'save' || code === 'invalid');
    }
    if (!snapshot(j) || j.defsRev !== version || (key !== undefined && !hasSetting(j.values, key))) return uncertain();
    if (
      edit.kind === 'removeUnknown' &&
      (cleanupReceipt.safeParse(j.applied).data?.removed !== edit.body.entries.length ||
        !Array.isArray(j.problems) ||
        j.problems.some((p) => p?.code === 'unknown'))
    )
      return uncertain();
    if (comparison && !confirmed(comparison, j.applied, j.values[comparison.body.key])) return uncertain();
    if (!state.refresh && revision === state.revision) publish(j, owner);
    return undefined;
  } catch (e) {
    if (channels[owner] !== state) return t('settings.error.unconfirmed');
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
        if (channels[owner] === state) await readOwner(owner, AbortSignal.timeout(10_000), keys);
      }
    }
  }
}

// Compare the exact row shown to the user, including which machines
// inherit it. An older owner must not receive an unconditional retry.
export async function compareGlobalSetting(key: string, seen: SettingState, value: SettingValue | null) {
  const settings = useSettings.getState();
  const def = settings.defs.find((d) => d.key === key);
  if (!def || settings.values[key] !== seen || (seen.source !== 'default' && seen.source !== 'global')) return t('settings.error.conflict');
  const body: GlobalEdit = { key, source: seen.source, expected: seen.value, value };
  if (def.scope !== 'app') body.overrides = seen.machines ?? {};
  return change({ kind: 'global', owner: ownerOf(key), body, fallback: def.default });
}

/** Ordinary global edits display immediately. Switches that activate
 * external work use compareGlobalSetting and wait for the owner. */
export function setSetting(key: string, value: SettingValue, machine?: string): Promise<string | undefined> {
  if (machine === '') return Promise.resolve(t('settings.error.scope'));
  const s = useSettings.getState();
  const cur = s.values[key];
  if (s.catalog[ownerOf(key)] && !s.defs.some((d) => d.key === key)) return Promise.resolve(t('settings.error.conflict'));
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
