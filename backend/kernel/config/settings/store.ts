// @state server-settings | Hub file and machine override | Local writes or external JSONC changes | Reread and verify against declarations | Preserve unknown keys and refuse ambiguous edits | Editable settings file and flags
// @state-input host-file-versions | Rebase on external edits and refuse a change during publication
// The one settings system of the hub and of its clients (the web UI, also
// inside the desktop app), modeled on VS Code's: typed definitions
// (define.ts), a hand-editable JSONC file on the hub host, layered values
// and generic settings UIs rendered from the definitions.
//
// A value comes from, in order: the command line (which locks the setting,
// also for every machine), the machine's own value for settings whose scope
// allows one, the file's global value, the default.
//
// The file (settings.json in the namespace's data directory, which every
// hub of the namespace shares: kernel/config/paths.ts) holds global values
// as top-level "key": value members and a machine's own values under
// "[machine:<id>]". Settings of absent plugins stay dormant. Unknown and
// invalid values stay in the file and are reported as problems. A
// file that is not JSON keeps the values read before and refuses changes
// until it is fixed. A change applies to the file as it is then, and
// watch reads what the other hubs change.
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import type { Node } from 'jsonc-parser';
import { getNodeValue, parseTree } from 'jsonc-parser';
import type {
  SettingDefinition as DefJSON,
  SettingHints,
  SettingState as Value,
  Source,
} from '../../../../packages/hub-contract/src/settings.ts';
import { watchFile } from '#shared/host/userfile.ts';
import { ConfigFail, detailed, saveFailed } from '../fail.ts';
import type { GlobalChange } from './changes.ts';
import { members, parseText, removeValue, setValue, UserFile } from '../jsonc.ts';
import {
  settingTarget,
  validate,
  type Defs,
  type Module,
  type Requirement,
  type Section,
  type Setting,
  type SettingOwner,
  type SettingValue,
  type ValueOf,
} from './define.ts';

/** A setting with its key. */
export type Def = Setting & { readonly key: string };

export type { SettingDefinition as DefJSON, SettingState as Value, Source } from '../../../../packages/hub-contract/src/settings.ts';

/** Something wrong in the settings file: an unrecognized key
 * ("unknown"), a value that does not validate ("invalid"), a per-machine
 * value of a setting without them ("scope") or a file that is not a JSON
 * object ("parse", without a key). */
export type Problem =
  | { code: 'unknown'; key: string; machine?: string; token: string; detail?: never }
  | { code: 'invalid' | 'scope' | 'parse'; key?: string; machine?: string; detail?: string; token?: never };

/** A setting whose value changed, globally (machine "") or for one machine. */
export interface Change {
  key: string;
  machine: string;
}

/** Every setting's value and the file's problems: what the API returns and
 * pushes after each change. */
export interface State {
  values: Record<string, Value>;
  problems: Problem[];
}

/** A setting's command-line flag, for the command line's parser: it takes
 * a value (--gui off, --gui=off) and locks the setting. */
export interface SettingFlag {
  /** Without dashes. */
  name: string;
  key: string;
  usage: string;
  /** The default as the flag takes it. */
  default: string;
}

export interface SettingsOptions {
  /** Permanent definitions, independent of plugin membership. */
  modules?: readonly Module[];
  /** Initial catalog, replaced as a unit when its membership changes. */
  catalog?: readonly Module[];
  /** The command line's values by flag name (the values of others are
   * ignored): they set and lock their settings. */
  flags?: Readonly<Record<string, unknown>>;
  /** How often watch looks at the file. */
  pollMs?: number;
  /** Where a file that cannot be used is told. */
  logger?: (line: string) => void;
}

/** Keys whose value type T can be read as. */
type KeysOf<S extends Defs, T> = {
  [K in keyof S & string]: ValueOf<S[K]> extends T ? K : T extends ValueOf<S[K]> ? K : never;
}[keyof S & string];

// "[machine:<id>]" holds a machine's own values in the file.
const machineKey = (id: string) => `[machine:${id}]`;
const machineOf = (key: string): string | undefined => /^\[machine:(.+)\]$/s.exec(key)?.[1];

// Reading keeps the last member of a name. A JSONC edit would target
// the first one, so refuse ambiguous paths before modifying the file.
function editableMember(parent: Node | undefined, key: string) {
  if (parent?.type !== 'object') return;
  let result: Node | undefined;
  for (const property of parent.children ?? []) {
    const [name, value] = property.children ?? [];
    if (name?.value !== key) continue;
    if (result) throw new ConfigFail('conflict', 409, 'ambiguous settings entry');
    result = value;
  }
  return result;
}

/** Bounds machine ids taken from requests. */
const validMachine = (id: string) => id !== '' && Buffer.byteLength(id) <= 256 && !/[\0\n\r[\]]/.test(id);

const clone = <T extends SettingValue>(v: T): T => (Array.isArray(v) ? (v.slice() as T) : v);
const same = (a: SettingValue, b: SettingValue) =>
  Array.isArray(a) ? Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i]) : a === b;
const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The values the file sets. */
interface Values {
  global: Map<string, SettingValue>;
  machines: Map<string, Map<string, SettingValue>>;
}

function compileCatalog(modules: readonly Module[], args: SettingsOptions['flags']) {
  const { sections, defs } = definitions(modules);
  const flags = new Map<string, SettingValue>();
  const atMostOf = new Map<string, Def[]>();
  for (const d of defs) {
    if (d.atMost) atMostOf.set(d.atMost, [...(atMostOf.get(d.atMost) ?? []), d]);
    const value = d.flag ? args?.[d.flag] : undefined;
    if (typeof value === 'string') flags.set(d.key, fromFlag(d, value));
  }
  return {
    sections,
    defs,
    flags,
    atMostOf,
    defsByName: [...defs].sort((a, b) => byName(a.key, b.key)),
    byKey: new Map(defs.map((d) => [d.key, d])),
    defsJSON: undefined as DefJSON[] | undefined,
  };
}

/** The flags of the modules' settings, in UI order. */
export function settingFlags(modules: readonly Module[]): SettingFlag[] {
  return definitions(modules)
    .defs.filter((d) => d.flag)
    .map((d) => ({ name: d.flag!, key: d.key, usage: d.usage ?? '', default: flagText(d.default) }));
}

/** The modules' sections and settings in UI order; invalid definitions
 * throw: they are programming errors. */
function definitions(modules: readonly Module[]): { sections: Section[]; defs: Def[] } {
  const sections: Section[] = [];
  for (const m of modules) {
    for (const s of m.sections ?? []) {
      const sec: Section = {
        id: s.id,
        order: s.order,
        ...(s.domain ? { domain: s.domain } : {}),
        ...(s.plugin ? { plugin: s.plugin } : {}),
      };
      const had = sections.find((x) => x.id === s.id);
      // A section several modules declare alike (the AI providers' one, which
      // every feature with purposes names) is one; a different one is an error.
      if (had && JSON.stringify(had) === JSON.stringify(sec)) continue;
      if (had) throw new Error(`settings: duplicate section ${s.id}`);
      sections.push(sec);
    }
  }
  sections.sort((a, b) => a.order - b.order);
  const index = (id: string) => sections.findIndex((s) => s.id === id);
  const defs: Def[] = [];
  const keys = new Set<string>();
  for (const m of modules) {
    for (const [key, s] of Object.entries(m.settings ?? {})) {
      if (keys.has(key) || key === '' || key.startsWith('[')) throw new Error(`settings: invalid or duplicate key ${key}`);
      settingTarget(s.owner, s.scope);
      if (index(s.section) < 0) throw new Error(`settings: ${key} is in unknown section ${s.section}`);
      const r = validate(s, s.default);
      if (!r.ok) throw new Error(`settings: ${key}: default ${JSON.stringify(s.default)}: ${r.why}`);
      keys.add(key);
      defs.push({ ...s, key, default: r.value });
    }
  }
  checkRelations(defs);
  defs.sort((a, b) => index(a.section) - index(b.section) || a.order - b.order);
  return { sections, defs };
}

/** What a setting says of others names settings that exist, with values
 * they can have. */
function checkRelations(defs: readonly Def[]): void {
  const byKey = new Map(defs.map((d) => [d.key, d]));
  const needs = (key: string, rs: readonly Requirement[] | undefined) => {
    for (const r of rs ?? []) {
      const other = byKey.get(r.key);
      if (!other) throw new Error(`settings: ${key} requires unknown setting ${r.key}`);
      for (const v of r.values) {
        const ok = validate(other, v);
        if (!ok.ok || JSON.stringify(ok.value) !== JSON.stringify(v))
          throw new Error(`settings: ${key} requires ${r.key} = ${JSON.stringify(v)}: not one of its values`);
      }
    }
  };
  for (const d of defs) {
    needs(d.key, d.requires);
    for (const [o, rs] of Object.entries(d.optionRequires ?? {})) {
      if (!d.enum?.includes(o)) throw new Error(`settings: ${d.key}: optionRequires names ${o}, not one of its values`);
      needs(`${d.key}=${o}`, rs);
    }
    if (d.inheritsFrom) {
      const from = byKey.get(d.inheritsFrom);
      if (!from || from.type !== d.type) throw new Error(`settings: ${d.key} inherits from ${d.inheritsFrom}, not an enum setting`);
      for (const v of d.enum ?? [])
        if (v !== 'inherit' && !from.enum?.includes(v)) throw new Error(`settings: ${d.key}: ${v} is not a value of ${d.inheritsFrom}`);
    }
    if (d.entity && !d.key.endsWith(`.${d.entity.id}`)) throw new Error(`settings: ${d.key} is not about ${d.entity.id}`);
    // A set of options that grows is chosen from a list (docs/features/52,
    // Choosing a control): side by side, adding one would change its control.
    if (d.growing && d.type !== 'enum' && d.type !== 'string') throw new Error(`settings: ${d.key}: only an enum or a string grows`);
    if (d.growing && d.control === 'segmented') throw new Error(`settings: ${d.key}: a growing set of options cannot be segmented`);
    if (d.atMost) {
      const bound = byKey.get(d.atMost);
      if (d.type !== 'number' || bound?.type !== 'number')
        throw new Error(`settings: ${d.key} at most ${d.atMost}: not two number settings`);
      if (bound.scope !== d.scope) throw new Error(`settings: ${d.key} at most ${d.atMost}: their scopes differ`);
    }
  }
}

/** A value the way its flag takes it. */
function flagText(v: SettingValue): string {
  return Array.isArray(v) ? v.join(',') : String(v);
}

const decimal = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

/** A flag's text as a value of the setting: true, on, yes or 1 (false,
 * off, no, 0) for a bool, a decimal number, items separated by commas. */
function fromFlag(d: Def, text: string): SettingValue {
  const refuse = (why: string) => detailed('invalid', 400, `invalid value: --${d.flag}: ${why}`);
  let v: unknown = text;
  switch (d.type) {
    case 'bool': {
      const t = text.toLowerCase();
      if (['true', 'on', 'yes', '1'].includes(t)) v = true;
      else if (['false', 'off', 'no', '0'].includes(t)) v = false;
      else throw refuse(`${d.key} must be true or false (on or off)`);
      break;
    }
    case 'number':
      if (!decimal.test(text)) throw refuse(`${d.key} must be a number`);
      v = Number(text);
      break;
    case 'list':
      v = text === '' ? [] : text.split(',');
      break;
  }
  const r = validate(d, v);
  if (!r.ok) throw refuse(`${d.key}: ${r.why}`);
  return r.value;
}

/** What the UIs need to render a setting beyond its type and place
 * (define.ts): only what is set. */
export function hintsOf(d: Def): SettingHints {
  const copy = (rs: readonly Requirement[]) => rs.map((r) => ({ key: r.key, values: r.values.map((v) => clone(v)) }));
  return {
    ...(d.requires?.length ? { requires: copy(d.requires) } : {}),
    ...(d.effect ? { effect: d.effect } : {}),
    ...(d.advanced ? { advanced: true } : {}),
    ...(d.entity ? { entity: { ...d.entity } } : {}),
    ...(d.vocab ? { vocab: d.vocab } : {}),
    ...(d.control ? { control: d.control } : {}),
    ...(d.growing ? { growing: true } : {}),
    ...(d.inheritsFrom ? { inheritsFrom: d.inheritsFrom } : {}),
    ...(d.atMost ? { atMost: d.atMost } : {}),
    ...(d.optionRequires ? { optionRequires: Object.fromEntries(Object.entries(d.optionRequires).map(([o, rs]) => [o, copy(rs)])) } : {}),
  };
}

/** Holds the definitions and the current values. S types the keys of a
 * store made of known modules (of). */
export class Settings<S extends Defs = Defs> {
  #file: UserFile;
  #catalog: ReturnType<typeof compileCatalog>;
  readonly #initial: readonly Module[];
  readonly #arguments: SettingsOptions['flags'];
  readonly #registered = new Map<symbol, readonly Module[]>();
  readonly #catalogKey = Symbol();
  readonly #revision = { backend: 0, ui: 0 };
  readonly #guards = new Set<(key: string, value: SettingValue) => void>();
  readonly #subs = new Set<(changes: Change[]) => void>();
  readonly #pollMs: number;
  // The file's text as last read or written: changes are edits of it.
  #text = '';
  // Set while the file is not a JSON object: the defaults are in effect and
  // nothing is written over it until it is fixed.
  #broken = false;
  // Why a file edited while it was good is not a JSON object, seen once: it
  // is looked at again on the next poll (a save may have been seen half
  // written) before the values go back to the defaults. Nothing is written
  // over it meanwhile.
  #unsure: string | undefined;
  readonly #log: (line: string) => void;
  #values: Values = { global: new Map(), machines: new Map() };
  #problems: Problem[] = [];
  #inactive: ReadonlySet<string> = new Set();

  /** A store of the modules' settings saved in path ("" keeps them in
   * memory). Invalid definitions throw, and so does an invalid flag's
   * value (a ConfigFail, invalid). */
  constructor(path = '', o: SettingsOptions = {}) {
    this.#file = new UserFile(path);
    this.#pollMs = o.pollMs ?? 2000;
    this.#log = o.logger ?? (() => {});
    this.#initial = [...(o.modules ?? [])];
    this.#arguments = { ...o.flags };
    if (o.catalog) this.#registered.set(this.#catalogKey, o.catalog);
    this.#catalog = compileCatalog([...this.#initial, ...(o.catalog ?? [])], this.#arguments);
  }

  defsRev(owner: SettingOwner) {
    return this.#revision[owner];
  }

  /** Validate before retiring any old owner. Use the latest text at commit:
   * another client can edit values while a plugin drains. No file is written. */
  prepareCatalog(modules: readonly Module[], inactive: ReadonlySet<string> = new Set()) {
    return this.#prepare(this.#catalogKey, modules, inactive);
  }

  #prepare(key: symbol, modules?: readonly Module[], inactive = this.#inactive) {
    const next = new Map(this.#registered);
    if (modules) next.set(key, modules);
    else next.delete(key);
    const catalog = compileCatalog([...this.#initial, ...[...next.values()].flat()], this.#arguments);
    const changed = (['backend', 'ui'] as const).filter((owner) => {
      const defs = catalog.defs.filter((d) => d.owner === owner);
      const used = new Set(defs.map((d) => d.section));
      return (
        !isDeepStrictEqual(this.defs(owner), defs) ||
        !isDeepStrictEqual(
          this.sections(owner),
          catalog.sections.filter((s) => used.has(s.id)),
        )
      );
    });
    return () => {
      if (modules) this.#registered.set(key, modules);
      else this.#registered.delete(key);
      const before = this.#effective();
      const problems = JSON.stringify(this.#problems);
      // Catch a hand edit even before the directory watcher has fired.
      // A transient read error must not lose our last good values.
      if (this.path) {
        try {
          this.#read(true);
        } catch (error) {
          this.#log('settings: ' + String(error));
        }
      }
      this.#catalog = catalog;
      const recheck = changed.length || !isDeepStrictEqual(this.#inactive, inactive);
      this.#inactive = inactive;
      if (recheck && !this.#broken) this.#apply(this.#text, members(parseTree(this.#text)) ?? new Map());
      for (const owner of changed) this.#revision[owner]++;
      const changes = diff(before, this.#effective());
      const notify = changed.length || changes.length || JSON.stringify(this.#problems) !== problems;
      return () => {
        if (notify) this.#notify(changes);
      };
    };
  }

  register(modules: readonly Module[]) {
    const key = Symbol();
    this.#prepare(key, modules)()();
    return {
      dispose: () => {
        if (this.#registered.has(key)) this.#prepare(key)()();
      },
    };
  }

  /** The settings file ("" in memory). */
  get path(): string {
    return this.#file.path;
  }

  /** The same store, typed by a module registered in it: of(m).get(key)
   * has the type of the key's setting. */
  of<T extends Defs>(m: Module<T>): Settings<T> {
    for (const key of Object.keys(m.settings ?? {}))
      if (!this.#catalog.byKey.has(key)) throw new Error(`settings: ${key} is not registered`);
    return this as unknown as Settings<T>;
  }

  /** The sections in UI order (when owner is given, only those with at
   * least one setting of that owner). */
  sections(owner?: SettingOwner): Section[] {
    if (!owner) return this.#catalog.sections.map((s) => ({ ...s }));
    const used = new Set(this.#catalog.defs.filter((d) => d.owner === owner).map((d) => d.section));
    return this.#catalog.sections.filter((s) => used.has(s.id)).map((s) => ({ ...s }));
  }

  /** The definitions in UI order (optionally filtered by owner). */
  defs(owner?: SettingOwner): readonly Def[] {
    return owner ? this.#catalog.defs.filter((d) => d.owner === owner) : this.#catalog.defs;
  }

  /** A setting's definition. */
  lookup(key: string): Def | undefined {
    return this.#catalog.byKey.get(key);
  }

  /** The definitions for the API, in UI order (optionally filtered by owner). */
  definitions(owner?: SettingOwner): DefJSON[] {
    this.#catalog.defsJSON ??= this.#catalog.defs.map((d) => ({
      key: d.key,
      type: d.type,
      default: clone(d.default),
      ...(d.enum?.length ? { enum: [...d.enum] } : {}),
      ...(d.min !== undefined ? { min: d.min } : {}),
      ...(d.max !== undefined ? { max: d.max } : {}),
      ...(d.integer ? { integer: true } : {}),
      ...(d.step ? { step: d.step } : {}),
      ...(d.item ? { item: d.item } : {}),
      ...(d.length ? { length: d.length } : {}),
      ...(d.options?.length ? { options: [...d.options] } : {}),
      ...settingTarget(d.owner, d.scope),
      ...(d.multiline ? { multiline: true } : {}),
      section: d.section,
      ...(d.group ? { group: d.group } : {}),
      order: d.order,
      ...(d.flag ? { flag: d.flag } : {}),
      ...hintsOf(d),
    }));
    const list = owner ? this.#catalog.defsJSON.filter((d) => d.owner === owner) : this.#catalog.defsJSON;
    return structuredClone(list);
  }

  /** Reads the file (a missing one is empty); throws when it cannot be
   * read. A file that is not JSON is reported as a problem, and the
   * defaults are used. */
  load(): void {
    if (this.path) this.#read();
  }

  /** Reads the file again if someone changed it since it was last read or
   * written; subscribers learn what changed. A file that is not JSON is
   * looked at once more on the next call before the values go back to
   * the defaults. */
  reload(): void {
    if (!this.#file.changed()) {
      const why = this.#unsure;
      if (why !== undefined) this.#changing(() => this.#fallBack(why));
      return;
    }
    this.#changing(() => this.#read(true));
  }

  /** Runs fn, and tells the subscribers what it changed. */
  #changing(fn: () => void, writing = false): void {
    const before = this.#effective();
    const problems = JSON.stringify(this.#problems);
    try {
      fn();
    } catch (error) {
      if (writing) throw saveFailed(error);
      return;
    }
    const changes = diff(before, this.#effective());
    if (changes.length > 0 || JSON.stringify(this.#problems) !== problems) this.#notify(changes);
  }

  /** Reloads the file when it is edited by hand, watching its directory until
   * signal aborts (falling back to polling every pollMs / everyMs only when
   * filesystem watching is unavailable). */
  watch(signal: AbortSignal, everyMs = this.#pollMs): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    if (!this.path) {
      return new Promise((resolve) => {
        const onAbort = () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        };
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }
    let recheck: ReturnType<typeof setTimeout> | undefined;
    const clearRecheck = () => {
      if (recheck !== undefined) {
        clearTimeout(recheck);
        recheck = undefined;
      }
    };
    const onAbort = () => {
      clearRecheck();
      signal.removeEventListener('abort', onAbort);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    const check = () => {
      clearRecheck();
      this.reload();
      // A half-written or broken edit is seen once (#unsure) before falling
      // back to defaults; arm one single-shot confirmation check only then.
      if (this.#unsure !== undefined && !signal.aborted) {
        recheck = setTimeout(
          () => {
            recheck = undefined;
            if (!signal.aborted && this.#unsure !== undefined) this.reload();
          },
          Math.min(everyMs, 500),
        );
      }
    };
    return watchFile(signal, this.path, check, { fallbackPollMs: everyMs }).finally(() => {
      clearRecheck();
      signal.removeEventListener('abort', onAbort);
    });
  }

  /** A setting's value for a machine ("" or absent: the global value).
   * An unknown key throws: settings are registered before they are read. */
  get<K extends keyof S & string>(key: K, machine = ''): ValueOf<S[K]> {
    return clone(this.#valueFor(this.#def(key), machine)[0]) as ValueOf<S[K]>;
  }

  /** A bool setting's value (false if it is not a bool). */
  bool(key: KeysOf<S, boolean>, machine = ''): boolean {
    return this.#valueFor(this.#def(key), machine)[0] === true;
  }

  /** A string, enum or color setting's value ("" if it is none). */
  string(key: KeysOf<S, string>, machine = ''): string {
    const v = this.#valueFor(this.#def(key), machine)[0];
    return typeof v === 'string' ? v : '';
  }

  /** A number setting's value (0 if it is not a number). */
  number(key: KeysOf<S, number>, machine = ''): number {
    const v = this.#valueFor(this.#def(key), machine)[0];
    return typeof v === 'number' ? v : 0;
  }

  /** Validates and saves a value, globally (machine "") or as a machine's
   * own; throws a Fail: unknown, scope, invalid, locked, file, save. */
  set(key: string, machine: string, value: unknown): void {
    const d = this.#known(key);
    if (machine && (d.scope === 'app' || !validMachine(machine))) throw detailed('scope', 400, `setting has no per-machine values: ${key}`);
    const r = validate(d, value);
    if (!r.ok) throw detailed('invalid', 400, `invalid value: ${key}: ${r.why}`);
    this.#change(d, machine, r.value);
  }

  /** Removes a value: the global one (machine "") falls back to the
   * default, a machine's own to the global value. Throws as set. */
  reset(key: string, machine: string): void {
    const d = this.#known(key);
    if (machine && !validMachine(machine)) throw detailed('scope', 400, `setting has no per-machine values: ${key}`);
    this.#change(d, machine, undefined);
  }

  /** An explicit value and an equal default are distinct decisions. A
   * request to keep the current state must not pin a default to disk. */
  compareGlobal({ key, source, expected, value, overrides }: GlobalChange) {
    const d = this.#known(key);
    if (d.scope === 'app' ? overrides !== undefined : !overrides)
      throw new ConfigFail('scope', 400, 'unexpected or missing machine overrides');
    const next = value === null ? undefined : validate(d, value);
    if (next && !next.ok) throw detailed('invalid', 400, `invalid value: ${key}: ${next.why}`);
    this.#change(d, '', next?.value, () => {
      const [current, origin] = this.#valueFor(d, '');
      if (origin !== source || !same(current, expected) || this.#problems.some((p) => !p.machine && p.key === key))
        throw new ConfigFail('conflict', 409, 'global setting changed');
      if (overrides && !this.#sameOverrides(key, overrides)) throw new ConfigFail('conflict', 409, 'machine overrides changed');
      return next ? !same(current, next.value) : origin === 'global';
    });
  }

  #sameOverrides(key: string, expected: Record<string, SettingValue>) {
    if (this.#problems.some((p) => p.key === key && p.machine)) return false;
    let count = 0;
    for (const [id, values] of this.#values.machines) {
      const own = values.get(key);
      if (own === undefined) continue;
      if (!Object.hasOwn(expected, id) || !same(own, expected[id]!)) return false;
      count++;
    }
    return count === Object.keys(expected).length;
  }

  /** Compare stored overrides, including absence, rather than an effective
   * value that may be inherited. No await separates refresh, check and save. */
  compareMachine(
    key: string,
    machine: string,
    expected: SettingValue | null,
    value: SettingValue | null,
    from?: string,
    inherited?: SettingValue,
  ) {
    const d = this.#known(key);
    if (d.scope === 'app' || !validMachine(machine) || (from !== undefined && (!validMachine(from) || from === machine || value === null)))
      throw new ConfigFail('scope', 400, 'invalid machine override');
    const next = value === null ? undefined : validate(d, value);
    if (next && !next.ok) throw detailed('invalid', 400, `invalid value: ${key}: ${next.why}`);
    this.#change(d, machine, next?.value, () => {
      const matches = (id: string, want: SettingValue | null) => {
        const own = this.#values.machines.get(id)?.get(key);
        if (this.#problems.some((p) => p.machine === id && p.key === key)) return false;
        return want === null ? own === undefined : own !== undefined && same(own, want);
      };
      if (
        !matches(machine, expected) ||
        (from !== undefined && !matches(from, value)) ||
        // Removing an override also depends on the value it will expose.
        (inherited !== undefined && ((expected !== null && value !== null) || !same(this.#valueFor(d, '')[0], inherited)))
      )
        throw new ConfigFail('conflict', 409, 'machine override changed');
      return expected === null || value === null ? expected !== value : !same(expected, value);
    });
  }

  /** Refuses value of d for machine ("" for the global value, which every
   * machine without its own takes) that would break a limit between two
   * number settings (atMost): above the setting it may not exceed, or
   * below a setting that may not exceed it. */
  #bounded(d: Def, machine: string, value: SettingValue): void {
    if (d.type !== 'number' || typeof value !== 'number') return;
    // The machines the value applies to: one, or all those without their own.
    const own = (m: string) => this.#values.machines.get(m)?.has(d.key) ?? false;
    const machines = machine ? [machine] : ['', ...[...this.#values.machines.keys()].filter((m) => !own(m))];
    const invalid = (reason: string) => {
      throw detailed('invalid', 400, `invalid value: ${d.key}: ${reason}`);
    };
    for (const m of machines) {
      if (d.atMost) {
        const limit = this.#valueFor(this.#known(d.atMost), m)[0];
        if (typeof limit === 'number' && value > limit) invalid(`must be at most ${d.atMost} (${limit})`);
      }
      for (const below of this.#catalog.atMostOf.get(d.key) ?? []) {
        const v = this.#valueFor(below, m)[0];
        if (typeof v === 'number' && value < v) invalid(`must be at least ${below.key} (${v})`);
      }
    }
  }

  /** Gives a machine's own values to the machine that replaces it (an SSH
   * machine whose address changed gets a new id): its entry is moved to
   * the new id's, unless that one has an entry already. Returns how many
   * values moved. Throws as set. */
  moveMachine(from: string, to: string): number {
    if (!validMachine(from) || !validMachine(to) || from === to) return 0;
    this.#fresh();
    const tree = parseTree(this.#text);
    const entry = editableMember(tree, machineKey(from));
    if (!entry || entry.type !== 'object' || !entry.children?.length || members(tree)?.has(machineKey(to))) return 0;
    const own = getNodeValue(entry) as Record<string, SettingValue>;
    let text = removeValue(this.#text, [machineKey(from)]);
    text = setValue(text, [machineKey(to)], own, machineSlot(machineKey(to)));
    this.#save(text, []);
    return Object.keys(own).length;
  }

  removeUnknown(entries: readonly string[]): number {
    this.#fresh(true);
    const ignored = this.#problems.filter((p) => p.code === 'unknown');
    const expected = new Set(entries);
    if (entries.length !== expected.size) throw new ConfigFail('invalid', 400, 'duplicate settings entry');
    if (expected.size !== ignored.length || ignored.some((p) => !expected.has(p.token)))
      throw new ConfigFail('conflict', 409, 'unknown settings changed');
    if (ignored.length === 0) return 0;
    const tree = parseTree(this.#text);
    const machines = new Map<string, Node | undefined>();
    let text = this.#text;
    for (const { key, machine } of ignored) {
      const block = machine && machineKey(machine);
      if (block && !machines.has(block)) machines.set(block, editableMember(tree, block));
      editableMember(block ? machines.get(block) : tree, key);
      text = removeValue(text, block ? [block, key] : [key]);
    }
    const remaining = members(parseTree(text));
    for (const block of machines.keys()) {
      if (members(remaining?.get(block))?.size === 0) text = removeValue(text, [block]);
    }
    this.#save(text, []);
    return ignored.length;
  }

  /** Validate the effective user value before any write, including a reset.
   * External edits still load and are reconciled by the owning component. */
  beforeWrite(check: (key: string, value: SettingValue) => void): () => void {
    this.#guards.add(check);
    return () => this.#guards.delete(check);
  }

  /** Calls fn after values change (through set and reset, or an edit of
   * the file); changes are empty when only the problems did. Returns what
   * unsubscribes it. */
  onChange(fn: (changes: Change[]) => void): () => void {
    this.#subs.add(fn);
    return () => this.#subs.delete(fn);
  }

  /** The current values (keys sorted) and the file's problems; when owner
   * is given, only that owner's settings and their problems (parse errors
   * apply to both halves; unknown keys and invalid machine blocks belong
   * to the backend half). */
  state(): State;
  state(owner: SettingOwner): State & { defsRev: number };
  state(owner?: SettingOwner) {
    const values: Record<string, Value> = {};
    const machines = [...this.#values.machines.keys()].sort(byName);
    for (const d of this.#catalog.defsByName) {
      if (owner && d.owner !== owner) continue;
      const [value, source] = this.#valueFor(d, '');
      const e: Value = { value: clone(value), source };
      if (d.scope !== 'app') {
        for (const m of machines) {
          const v = this.#values.machines.get(m)!.get(d.key);
          if (v !== undefined) (e.machines ??= {})[m] = clone(v);
        }
      }
      if (source === 'flag') e.locked = true;
      values[d.key] = e;
    }
    const problems = owner
      ? this.#problems
          .filter((p) => {
            if (p.code === 'parse') return true;
            const d = p.key !== undefined ? this.#catalog.byKey.get(p.key) : undefined;
            if (d) return d.owner === owner;
            return owner === 'backend';
          })
          .map((p) => ({ ...p }))
      : this.#problems.map((p) => ({ ...p }));
    return owner ? { values, problems, defsRev: this.defsRev(owner) } : { values, problems };
  }

  #def(key: string): Def {
    const d = this.#catalog.byKey.get(key);
    if (!d) throw new Error(`settings: unknown setting ${key}`);
    return d;
  }

  #known(key: string): Def {
    const d = this.#catalog.byKey.get(key);
    if (!d) throw new ConfigFail('unknown', 404, `unknown setting: ${key}`);
    return d;
  }

  #valueFor(d: Def, machine: string): [SettingValue, Source] {
    const flag = this.#catalog.flags.get(d.key);
    if (flag !== undefined) return [flag, 'flag'];
    if (machine && d.scope !== 'app') {
      const v = this.#values.machines.get(machine)?.get(d.key);
      if (v !== undefined) return [v, 'machine'];
    }
    const v = this.#values.global.get(d.key);
    return v !== undefined ? [v, 'global'] : [d.default, 'default'];
  }

  /** Reads the file into the values; throws when it cannot be read. A
   * file that is not a JSON object leaves the defaults in effect, at once
   * or, when edited while good (again), after one more look. */
  #read(again = false): void {
    const text = this.#file.read();
    // Re-reading the same bytes, including an editor's save without a
    // change, must preserve the random tokens already shown to clients.
    if (text === this.#text && !this.#broken && this.#unsure === undefined) return;
    const parsed = parseText(text);
    const top = parsed.error === undefined && parsed.tree !== undefined ? members(parsed.tree) : undefined;
    if (parsed.error !== undefined || (parsed.tree !== undefined && !top)) {
      const why = parsed.error ?? 'not a JSON object';
      if (again && !this.#broken) this.#unsure = why;
      else this.#fallBack(why);
      return;
    }
    if (this.#broken) this.#log(`settings: ${this.path}: read again`);
    this.#broken = false;
    this.#unsure = undefined;
    this.#apply(text, top ?? new Map());
  }

  /** The file is not a JSON object: the defaults until it is fixed. */
  #fallBack(why: string): void {
    if (!this.#broken) this.#log(`settings: ${this.path}: ${why}; the defaults are used until it is fixed`);
    this.#broken = true;
    this.#unsure = undefined;
    this.#values = { global: new Map(), machines: new Map() };
    this.#problems = [{ code: 'parse', detail: why }];
  }

  /** Makes text, whose members are top, the file's content. */
  #apply(text: string, top: Map<string, Node>): void {
    const values: Values = { global: new Map(), machines: new Map() };
    const problems: Problem[] = [];
    const value = (d: Def, node: Node): { ok: true; value: SettingValue } | { ok: false; why: string } => {
      const r = validate(d, getNodeValue(node));
      return r.ok ? r : { ok: false, why: `invalid value: ${d.key}: ${r.why}` };
    };
    for (const k of [...top.keys()].sort(byName)) {
      const node = top.get(k)!;
      const id = machineOf(k);
      if (id === undefined) {
        const d = this.#catalog.byKey.get(k);
        if (!d) {
          if (!this.#inactive.has(k)) problems.push({ key: k, code: 'unknown', token: randomUUID() });
          continue;
        }
        const r = value(d, node);
        if (r.ok) values.global.set(k, r.value);
        else problems.push({ key: k, code: 'invalid', detail: r.why });
        continue;
      }
      if (node.type === 'null') continue;
      const own = members(node);
      if (!own) {
        problems.push({ key: k, code: 'invalid', detail: 'must be an object of settings' });
        continue;
      }
      for (const key of [...own.keys()].sort(byName)) {
        const d = this.#catalog.byKey.get(key);
        if (!d) {
          if (!this.#inactive.has(key)) problems.push({ key, machine: id, code: 'unknown', token: randomUUID() });
        } else if (d.scope === 'app') {
          problems.push({ key, machine: id, code: 'scope' });
        } else {
          const r = value(d, own.get(key)!);
          if (!r.ok) {
            problems.push({ key, machine: id, code: 'invalid', detail: r.why });
            continue;
          }
          let vals = values.machines.get(id);
          if (!vals) values.machines.set(id, (vals = new Map()));
          vals.set(key, r.value);
        }
      }
    }
    this.#text = text;
    this.#values = values;
    this.#problems = problems;
  }

  /** Saves value (undefined removes it) and notifies the subscribers. */
  #change(d: Def, machine: string, value: SettingValue | undefined, check?: () => boolean): void {
    if (this.#catalog.flags.has(d.key)) throw new ConfigFail('locked', 409, `setting is fixed by a command-line flag: --${d.flag}`);
    this.#fresh(!!check);
    if (check && !check()) return;
    if (!machine) {
      editableMember(parseTree(this.#text), d.key);
      for (const guard of this.#guards) guard(d.key, value ?? d.default);
    }
    // Bounds and inherited values also depend on external edits just read.
    this.#bounded(d, machine, value ?? (machine ? this.#valueFor(d, '')[0] : d.default));
    const text = machine
      ? this.#machineEdit(d.key, machine, value)
      : value === undefined
        ? removeValue(this.#text, [d.key])
        : setValue(this.#text, [d.key], value, globalSlot(d.key));
    this.#save(text, [{ key: d.key, machine }]);
  }

  /** Reads edits made by hand since the last read, so a change keeps
   * them; refuses a file that is not a JSON object. */
  #fresh(compareContents = false): void {
    // A conditional decision also checks the current values and their origin.
    if ((compareContents && this.path) || this.#file.changed()) this.#changing(() => this.#read(), true);
    if (this.#broken || this.#unsure !== undefined) throw new ConfigFail('file', 409, 'the settings file has errors');
  }

  /** Writes text (an edit of the file's), makes it the values and tells
   * the subscribers, with made among the changes. */
  #save(text: string, made: Change[]): void {
    const before = this.#effective();
    if (text !== this.#text) {
      this.#file.write(text);
      this.#apply(text, members(parseTree(text)) ?? new Map());
    }
    const changes = diff(before, this.#effective());
    for (const m of made) if (!changes.some((c) => c.key === m.key && c.machine === m.machine)) changes.push(m);
    this.#notify(changes);
  }

  /** The text with machine's own value of key set (undefined removes it;
   * the machine's entry goes with its last value). */
  #machineEdit(key: string, machine: string, value: SettingValue | undefined): string {
    const mk = machineKey(machine);
    const entry = editableMember(parseTree(this.#text), mk);
    editableMember(entry, key);
    if (entry && entry.type !== 'object' && entry.type !== 'null') throw new ConfigFail('file', 409, 'the settings file has errors');
    const own = members(entry) ?? new Map<string, Node>();
    const left = [...own.keys()].filter((k) => k !== key).length + (value === undefined ? 0 : 1);
    if (left === 0) return removeValue(this.#text, [mk]);
    if (value === undefined) return removeValue(this.#text, [mk, key]);
    if (!own.size) return setValue(this.#text, [mk], { [key]: value }, machineSlot(mk));
    return setValue(this.#text, [mk, key], value, sortedSlot(key));
  }

  /** Every value the file sets, by machine ("" for global ones) and key. */
  #effective(): Map<string, { change: Change; value: SettingValue }> {
    const out = new Map<string, { change: Change; value: SettingValue }>();
    for (const [key, value] of this.#values.global) out.set(`\n${key}`, { change: { key, machine: '' }, value });
    for (const [machine, vals] of this.#values.machines) {
      for (const [key, value] of vals) out.set(`${machine}\n${key}`, { change: { key, machine }, value });
    }
    return out;
  }

  #notify(changes: Change[]): void {
    for (const fn of [...this.#subs]) {
      try {
        fn(changes);
      } catch (error) {
        this.#log('settings subscriber: ' + String(error));
      }
    }
  }
}

/** What differs between two sets of values, by key and machine. */
function diff(a: Map<string, { change: Change; value: SettingValue }>, b: Map<string, { change: Change; value: SettingValue }>): Change[] {
  const out: Change[] = [];
  for (const [k, v] of a) {
    const w = b.get(k);
    if (!w || !same(v.value, w.value)) out.push(v.change);
  }
  for (const [k, v] of b) if (!a.has(k)) out.push(v.change);
  return out.sort((x, y) => byName(x.key, y.key) || byName(x.machine, y.machine));
}

// Where a new member goes, so that a file the UIs write stays in order:
// global values sorted, then each machine's entry, sorted.
const sortedSlot = (key: string) => (names: string[]) => slot(names, (n) => n > key);
const globalSlot = (key: string) => (names: string[]) => slot(names, (n) => machineOf(n) !== undefined || n > key);
const machineSlot = (mk: string) => (names: string[]) => slot(names, (n) => machineOf(n) !== undefined && n > mk);
const slot = (names: string[], after: (name: string) => boolean) => {
  const i = names.findIndex(after);
  return i < 0 ? names.length : i;
};
