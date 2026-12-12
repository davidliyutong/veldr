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
// "[machine:<id>]". Keys it does not know and values that do not validate
// stay in it and are reported as problems; such a value counts as unset. A
// file that is not JSON keeps the values read before and refuses changes
// until it is fixed. A change applies to the file as it is then, and
// watch reads what the other hubs change.
import type { Node } from 'jsonc-parser';
import { getNodeValue, parseTree } from 'jsonc-parser';
import { watchFile } from '#shared/host/userfile.ts';
import { ConfigFail, detailed, saveFailed } from '../fail.ts';
import { members, parseText, removeValue, setValue, UserFile } from '../jsonc.ts';
import {
  validate,
  type Control,
  type Defs,
  type Effect,
  type Entity,
  type Module,
  type Requirement,
  type Scope,
  type Section,
  type Setting,
  type SettingOwner,
  type SettingType,
  type SettingValue,
  type ValueOf,
} from './define.ts';

/** A setting with its key. */
export type Def = Setting & { readonly key: string };

/** Where a setting's current value comes from. */
export type Source = 'default' | 'global' | 'machine' | 'flag';

/** Something wrong in the settings file: a key no definition has
 * ("unknown"), a value that does not validate ("invalid"), a per-machine
 * value of a setting without them ("scope") or a file that is not a JSON
 * object ("parse", without a key). */
export interface Problem {
  key?: string;
  machine?: string;
  code: string;
  detail?: string;
}

/** A setting whose value changed, globally (machine "") or for one machine. */
export interface Change {
  key: string;
  machine: string;
}

/** A definition as the API lists it (web/src/settings.ts SettingDef). */
export interface DefJSON {
  key: string;
  type: SettingType;
  default: SettingValue;
  enum?: string[];
  min?: number;
  max?: number;
  integer?: boolean;
  step?: number;
  item?: SettingType;
  length?: number;
  options?: string[];
  owner: SettingOwner;
  multiline?: boolean;
  scope: Scope;
  section: string;
  group?: string;
  order: number;
  flag?: string;
  /** Only an administrator of the hub may change it. */
  admin?: boolean;
  /** What it needs of other settings to matter (define.ts Requirement). */
  requires?: Requirement[];
  /** When a change applies, if not at once. */
  effect?: Effect;
  advanced?: boolean;
  /** The member of a family it is about. */
  entity?: Entity;
  /** An enum's vocabulary, control, whether its options grow (also a
   * string's), what its "inherit" follows and what its values need. */
  vocab?: string;
  control?: Control;
  growing?: boolean;
  inheritsFrom?: string;
  optionRequires?: Record<string, Requirement[]>;
  /** A number setting its value may not exceed. */
  atMost?: string;
}

/** A setting's state for the API: its global value and source, machines'
 * own values, and whether a flag fixes it. */
export interface Value {
  value: SettingValue;
  source: Source;
  machines?: Record<string, SettingValue>;
  locked?: boolean;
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
  /** Every module of the hub: the kernel's, the features'. */
  modules?: readonly Module[];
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
      if (s.owner !== 'ui' && s.owner !== 'backend') throw new Error(`settings: ${key}: missing or invalid owner ${String(s.owner)}`);
      if (s.owner === 'ui' && s.scope !== 'app')
        throw new Error(`settings: ${key}: UI-owned setting must have scope 'app' (got ${s.scope})`);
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
export function hintsOf(
  d: Def,
): Pick<
  DefJSON,
  'requires' | 'effect' | 'advanced' | 'entity' | 'vocab' | 'control' | 'growing' | 'inheritsFrom' | 'optionRequires' | 'atMost'
> {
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
  readonly #file: UserFile;
  readonly #sections: readonly Section[];
  readonly #defs: readonly Def[];
  readonly #defsByName: readonly Def[];
  readonly #byKey: ReadonlyMap<string, Def>;
  /** The number settings that may not exceed each one (atMost). */
  readonly #atMostOf = new Map<string, Def[]>();
  #defsJSON?: DefJSON[];
  readonly #flags = new Map<string, SettingValue>();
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

  /** A store of the modules' settings saved in path ("" keeps them in
   * memory). Invalid definitions throw, and so does an invalid flag's
   * value (a ConfigFail, invalid). */
  constructor(path = '', o: SettingsOptions = {}) {
    this.#file = new UserFile(path);
    this.#pollMs = o.pollMs ?? 2000;
    this.#log = o.logger ?? (() => {});
    const { sections, defs } = definitions(o.modules ?? []);
    this.#sections = sections;
    this.#defs = defs;
    this.#defsByName = [...defs].sort((a, b) => byName(a.key, b.key));
    this.#byKey = new Map(defs.map((d) => [d.key, d]));
    for (const d of defs) if (d.atMost) this.#atMostOf.set(d.atMost, [...(this.#atMostOf.get(d.atMost) ?? []), d]);
    for (const d of defs) {
      const text = d.flag ? o.flags?.[d.flag] : undefined;
      if (typeof text === 'string') this.#flags.set(d.key, fromFlag(d, text));
    }
  }

  /** The settings file ("" in memory). */
  get path(): string {
    return this.#file.path;
  }

  /** The same store, typed by a module registered in it: of(m).get(key)
   * has the type of the key's setting. */
  of<T extends Defs>(m: Module<T>): Settings<T> {
    for (const key of Object.keys(m.settings ?? {})) if (!this.#byKey.has(key)) throw new Error(`settings: ${key} is not registered`);
    return this as unknown as Settings<T>;
  }

  /** The sections in UI order (when owner is given, only those with at
   * least one setting of that owner). */
  sections(owner?: SettingOwner): Section[] {
    if (!owner) return this.#sections.map((s) => ({ ...s }));
    const used = new Set(this.#defs.filter((d) => d.owner === owner).map((d) => d.section));
    return this.#sections.filter((s) => used.has(s.id)).map((s) => ({ ...s }));
  }

  /** The definitions in UI order (optionally filtered by owner). */
  defs(owner?: SettingOwner): readonly Def[] {
    return owner ? this.#defs.filter((d) => d.owner === owner) : this.#defs;
  }

  /** A setting's definition. */
  lookup(key: string): Def | undefined {
    return this.#byKey.get(key);
  }

  /** The definitions for the API, in UI order (optionally filtered by owner). */
  definitions(owner?: SettingOwner): DefJSON[] {
    this.#defsJSON ??= this.#defs.map((d) => ({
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
      owner: d.owner,
      ...(d.multiline ? { multiline: true } : {}),
      scope: d.scope,
      section: d.section,
      ...(d.group ? { group: d.group } : {}),
      order: d.order,
      ...(d.flag ? { flag: d.flag } : {}),
      ...(d.admin ? { admin: true } : {}),
      ...hintsOf(d),
    }));
    const list = owner ? this.#defsJSON.filter((d) => d.owner === owner) : this.#defsJSON;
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
  #changing(fn: () => void): void {
    const before = this.#effective();
    const problems = JSON.stringify(this.#problems);
    try {
      fn();
    } catch {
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
    this.#bounded(d, machine, r.value);
    this.#change(d, machine, r.value);
  }

  /** Removes a value: the global one (machine "") falls back to the
   * default, a machine's own to the global value. Throws as set. */
  reset(key: string, machine: string): void {
    const d = this.#known(key);
    if (machine && !validMachine(machine)) throw detailed('scope', 400, `setting has no per-machine values: ${key}`);
    // What it falls back to must keep the limits too.
    const back = machine ? this.#valueFor(d, '')[0] : (this.#flags.get(d.key) ?? d.default);
    this.#bounded(d, machine, back);
    this.#change(d, machine, undefined);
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
    for (const m of machines) {
      if (d.atMost) {
        const limit = this.#valueFor(this.#known(d.atMost), m)[0];
        if (typeof limit === 'number' && value > limit)
          throw detailed('invalid', 400, `invalid value: ${d.key}: must be at most ${d.atMost} (${limit})`);
      }
      for (const below of this.#atMostOf.get(d.key) ?? []) {
        const v = this.#valueFor(below, m)[0];
        if (typeof v === 'number' && value < v)
          throw detailed('invalid', 400, `invalid value: ${d.key}: must be at least ${below.key} (${v})`);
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
    const top = members(parseTree(this.#text));
    const entry = top?.get(machineKey(from));
    if (!entry || entry.type !== 'object' || !entry.children?.length || top?.has(machineKey(to))) return 0;
    const own = getNodeValue(entry) as Record<string, SettingValue>;
    let text = removeValue(this.#text, [machineKey(from)]);
    text = setValue(text, [machineKey(to)], own, machineSlot(machineKey(to)));
    this.#save(text, []);
    return Object.keys(own).length;
  }

  /** Removes from the file the keys no setting has (globally and in
   * machines' entries; a machine's entry left empty goes too) and returns
   * how many. Throws as set. */
  removeUnknown(): number {
    this.#fresh();
    const ignored = this.#problems.filter((p) => p.code === 'unknown' && p.key !== undefined);
    if (ignored.length === 0) return 0;
    let text = this.#text;
    for (const p of ignored) text = removeValue(text, p.machine ? [machineKey(p.machine), p.key!] : [p.key!]);
    for (const m of new Set(ignored.flatMap((p) => (p.machine ? [machineKey(p.machine)] : [])))) {
      const entry = members(parseTree(text))?.get(m);
      if (entry?.type === 'object' && !entry.children?.length) text = removeValue(text, [m]);
    }
    this.#save(text, []);
    return ignored.length;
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
  state(owner?: SettingOwner): State {
    const values: Record<string, Value> = {};
    const machines = [...this.#values.machines.keys()].sort(byName);
    for (const d of this.#defsByName) {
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
            const d = p.key !== undefined ? this.#byKey.get(p.key) : undefined;
            if (d) return d.owner === owner;
            return owner === 'backend';
          })
          .map((p) => ({ ...p }))
      : this.#problems.map((p) => ({ ...p }));
    return { values, problems };
  }

  #def(key: string): Def {
    const d = this.#byKey.get(key);
    if (!d) throw new Error(`settings: unknown setting ${key}`);
    return d;
  }

  #known(key: string): Def {
    const d = this.#byKey.get(key);
    if (!d) throw new ConfigFail('unknown', 404, `unknown setting: ${key}`);
    return d;
  }

  #valueFor(d: Def, machine: string): [SettingValue, Source] {
    const flag = this.#flags.get(d.key);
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
        const d = this.#byKey.get(k);
        if (!d) {
          problems.push({ key: k, code: 'unknown' });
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
        const d = this.#byKey.get(key);
        if (!d) {
          problems.push({ key, machine: id, code: 'unknown' });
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
  #change(d: Def, machine: string, value: SettingValue | undefined): void {
    if (this.#flags.has(d.key)) throw new ConfigFail('locked', 409, `setting is fixed by a command-line flag: --${d.flag}`);
    this.#fresh();
    const text = machine
      ? this.#machineEdit(d.key, machine, value)
      : value === undefined
        ? removeValue(this.#text, [d.key])
        : setValue(this.#text, [d.key], value, globalSlot(d.key));
    this.#save(text, [{ key: d.key, machine }]);
  }

  /** Reads edits made by hand since the last read, so a change keeps
   * them; refuses a file that is not a JSON object. */
  #fresh(): void {
    if (this.#file.changed()) {
      const before = this.#effective();
      try {
        this.#read();
      } catch (e) {
        throw saveFailed(e);
      }
      const changes = diff(before, this.#effective());
      if (changes.length > 0) this.#notify(changes);
    }
    if (this.#broken || this.#unsure !== undefined) throw new ConfigFail('file', 409, 'the settings file has errors');
  }

  /** Writes text (an edit of the file's), makes it the values and tells
   * the subscribers, with made among the changes. */
  #save(text: string, made: Change[]): void {
    const before = this.#effective();
    if (text !== this.#text) {
      try {
        this.#file.write(text);
      } catch (e) {
        throw saveFailed(e);
      }
    }
    this.#apply(text, members(parseTree(text)) ?? new Map());
    const changes = diff(before, this.#effective());
    for (const m of made) if (!changes.some((c) => c.key === m.key && c.machine === m.machine)) changes.push(m);
    this.#notify(changes);
  }

  /** The text with machine's own value of key set (undefined removes it;
   * the machine's entry goes with its last value). */
  #machineEdit(key: string, machine: string, value: SettingValue | undefined): string {
    const mk = machineKey(machine);
    const entry = members(parseTree(this.#text))?.get(mk);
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
    for (const fn of [...this.#subs]) fn(changes);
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
