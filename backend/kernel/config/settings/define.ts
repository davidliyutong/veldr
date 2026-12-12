// How a setting is defined: a zod schema that validates a value as it
// comes from JSON (a request, the file) and gives its canonical form, with
// what the UIs need to render it and where it goes. The helpers (bool,
// int, number, text, enumOf, color, stringList, colorList) build both; a
// module (defineModule) holds a feature's settings by key, so a store of
// it types each key's value.
//
// Labels and descriptions are not here: the UIs translate settings.<key>,
// settings.<key>.desc and settings.<key>.<option> (an enum of a vocabulary:
// vocab.<vocab>.<option>; a setting about one of a family: the family's
// words with the entity's name, docs/features/13-settings-and-appearance.md).
// What the UIs need to render a setting well is here: what it requires of
// other settings, when a change applies, whether it is advanced, which
// control an enum takes, whether its set of options grows and what its
// "inherit" option follows.
import { z } from 'zod';

/** The type of a setting's value, as the API lists it. */
export type SettingType = 'bool' | 'number' | 'string' | 'enum' | 'color' | 'list';

/** Which machines may have their own value: none (app), any, or those
 * other than the hub's host. */
export type Scope = 'app' | 'machine' | 'remote-machine';

/** Which half of the hub owns a setting: the local UI side (stays on the
 * client's host, must have scope 'app') or the backend (shared by every
 * client of that backend, may vary per machine). */
export type SettingOwner = 'ui' | 'backend';

export type SettingValue = boolean | number | string | string[];

/** When a change applies, when not at once: the UIs say so beside it
 * ('reload': a change reloads the window, which reads it only when it
 * starts). */
export type Effect = 'reload' | 'newTerminals' | 'newPanes' | 'newChats' | 'reconnect' | 'restart' | 'coreStart';

/** A setting matters only while another one has one of values (canonical
 * form): the UIs grey it out and say which. */
export interface Requirement {
  key: string;
  values: readonly SettingValue[];
}

/** The member of a family a setting is about (chat.permissionMode.claude is
 * about the agent claude): its key is the family's key, a dot and id. */
export interface Entity {
  kind: 'agent' | 'usageProvider';
  id: string;
}

/** How an enum is chosen: its few values side by side, or from a list. */
export type Control = 'segmented' | 'select';

/** Where a setting goes and what may set it besides the UIs. */
export interface Placement {
  /** Which half of the hub owns the setting: 'ui' (scope must be 'app')
   * or 'backend'. */
  owner: SettingOwner;
  /** The section it is shown in; order places it there, group names a
   * heading within the section. */
  section: string;
  order?: number;
  group?: string;
  /** Absent: app. */
  scope?: Scope;
  /** A command-line flag that sets and locks the setting (its name without
   * dashes), with usage as its help. */
  flag?: string;
  usage?: string;
  /** Only an administrator of the hub may change it (what opens the hub to
   * the network: kernel/config/routes.ts refuses others `forbidden`). */
  admin?: boolean;
  /** What it needs of other settings to matter. */
  requires?: readonly Requirement[];
  /** When a change applies, if not at once. */
  effect?: Effect;
  /** For those who know what they change: listed last on its page,
   * folded. */
  advanced?: boolean;
  /** The member of a family it is about. */
  entity?: Entity;
}

export interface Setting<T extends SettingValue = SettingValue> {
  readonly type: SettingType;
  readonly default: T;
  /** Checks a value as decoded from JSON and gives its canonical form (a
   * color in lower case); its first issue's message says why not. */
  readonly schema: z.ZodType<T>;
  readonly owner: SettingOwner;
  readonly scope: Scope;
  readonly section: string;
  readonly order: number;
  readonly group?: string;
  readonly flag?: string;
  readonly usage?: string;
  /** Only an administrator of the hub may change it. */
  readonly admin?: boolean;
  /** The values of an enum. */
  readonly enum?: readonly string[];
  /** A number's bounds (absent: unbounded); integer refuses fractions;
   * step is what the UIs' stepper adds (absent: 1). */
  readonly min?: number;
  readonly max?: number;
  readonly integer?: boolean;
  readonly step?: number;
  /** A number setting its value may not exceed. */
  readonly atMost?: string;
  /** A list's items; length the number it must have (absent: up to
   * MAX_ITEMS); options the strings the UIs offer, others can be added. */
  readonly item?: 'string' | 'color';
  readonly length?: number;
  readonly options?: readonly string[];
  /** A string of several lines (the UIs edit it in a text area). */
  readonly multiline?: boolean;
  readonly requires?: readonly Requirement[];
  readonly effect?: Effect;
  readonly advanced?: boolean;
  readonly entity?: Entity;
  /** An enum's vocabulary: settings of the same values share their words
   * (vocab.<vocab>.<value>) and their control. */
  readonly vocab?: string;
  /** An enum's control, when its vocabulary does not decide it. */
  readonly control?: Control;
  /** Its set of options grows (a language, a font, a provider, values that
   * come from data): an enum, or a string the UIs offer a list for. The UIs
   * choose it from a list, never side by side, however few it has today,
   * so adding one never changes its control; a growing setting may not be
   * segmented (definitions refuses it). */
  readonly growing?: boolean;
  /** The setting an enum's "inherit" value follows (the UIs show what it
   * resolves to). */
  readonly inheritsFrom?: string;
  /** What other settings an enum's values need ("full" needs
   * chat.allowFullAccess): the UIs disable such a value and say why. */
  readonly optionRequires?: Readonly<Record<string, readonly Requirement[]>>;
}

/** A setting's value type. */
export type ValueOf<D> = D extends Setting<infer T> ? T : never;

/** Settings by key ("terminal.fontSize"). */
export type Defs = { readonly [key: string]: Setting };

/** The areas the UIs' navigation gathers the settings' pages in, in their
 * order: General & Appearance, Terminal, AI & Agents, Plugins & Tools,
 * Remote Access & Security, System & Maintenance. */
export const DOMAINS = ['general', 'terminal', 'ai', 'plugins', 'remote', 'system'] as const;
export type Domain = (typeof DOMAINS)[number];

/** A group of settings in the UIs, a page of their navigation: in its
 * domain, by order (the UIs' own pages, such as the keyboard shortcuts,
 * take their places among them). A feature's section names its feature
 * (plugin): the UIs say when it is off. */
export interface Section {
  id: string;
  order: number;
  /** Absent: plugins for a feature's section, general otherwise
   * (domainOf). */
  domain?: Domain;
  plugin?: string;
}

/** The domain a section's page is in. */
export const domainOf = (s: Pick<Section, 'domain' | 'plugin'>): Domain => s.domain ?? (s.plugin ? 'plugins' : 'general');

/** What a feature (or the kernel) registers: its sections and settings. */
export interface Module<S extends Defs = Defs> {
  readonly sections?: readonly Section[];
  readonly settings?: S;
}

export const defineModule = <const S extends Defs>(m: {
  sections?: readonly Section[];
  settings: S;
}): Module<S> & { readonly settings: S } => m;

/** The most bytes of a string, and items of a list. */
export const MAX_STRING = 4096;
export const MAX_ITEMS = 256;

/** A check beyond the type: why value is refused, or undefined. */
export type Check<T> = (value: T) => string | undefined;

type Options<T> = Placement & { default: T; check?: Check<T> };

// Every control character: C0 (line breaks, ESC, NUL…), DEL and C1. A
// string is shown in the UIs and written into the settings file.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

const plainText = z
  .string({ error: 'must be a string' })
  .refine((s) => !CONTROL.test(s) && Buffer.byteLength(s) <= MAX_STRING, 'contains control characters or is too long');

// A string of several lines keeps its line breaks (CRLF and CR become LF)
// and tabs; every other control character is refused.
const CONTROL_BUT_LINES = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

const multilineText = z
  .string({ error: 'must be a string' })
  .overwrite((s) => s.replace(/\r\n?/g, '\n'))
  .refine((s) => !CONTROL_BUT_LINES.test(s) && Buffer.byteLength(s) <= MAX_STRING, 'contains control characters or is too long');

const colorText = plainText.regex(/^#[0-9a-fA-F]{6}$/, 'must be a color #rrggbb').overwrite((s) => s.toLowerCase());

function setting<T extends SettingValue>(
  type: SettingType,
  schema: z.ZodType<T>,
  o: Options<T>,
  extra: Partial<Setting<T>> = {},
): Setting<T> {
  if (o.owner !== 'ui' && o.owner !== 'backend') throw new Error(`settings: invalid owner ${String(o.owner)}`);
  const scope = o.scope ?? 'app';
  if (o.owner === 'ui' && scope !== 'app') throw new Error(`settings: UI-owned setting must have scope 'app' (got ${scope})`);
  const check = o.check;
  return {
    type,
    default: o.default,
    schema: check
      ? schema.superRefine(
          (v, ctx) => {
            const why = check(v);
            if (why !== undefined) ctx.addIssue(why);
          },
          { when: (p) => p.issues.length === 0 },
        )
      : schema,
    owner: o.owner,
    scope,
    section: o.section,
    order: o.order ?? 0,
    ...(o.group ? { group: o.group } : {}),
    ...(o.flag ? { flag: o.flag, usage: o.usage ?? '' } : {}),
    ...(o.admin ? { admin: true } : {}),
    ...(o.requires?.length ? { requires: o.requires } : {}),
    ...(o.effect ? { effect: o.effect } : {}),
    ...(o.advanced ? { advanced: true } : {}),
    ...(o.entity ? { entity: o.entity } : {}),
    ...extra,
  };
}

export function bool(o: Options<boolean>): Setting<boolean> {
  return setting('bool', z.boolean({ error: 'must be true or false' }), o);
}

type NumberOptions = Options<number> & {
  min?: number;
  max?: number;
  step?: number;
  /** A number setting it may not exceed (a run's timeout, at most the
   * longest one allowed): the store refuses a value above it, and a value
   * of that setting below this one's. */
  atMost?: string;
};

/** A number; integer refuses fractions. */
export function number(o: NumberOptions & { integer?: boolean }): Setting<number> {
  let schema = z.number({ error: (iss) => (typeof iss.input === 'number' ? 'must be a finite number' : 'must be a number') });
  if (o.integer) schema = schema.int({ error: 'must be a whole number' });
  const { min, max } = o;
  if (min !== undefined || max !== undefined) {
    schema = schema.refine(
      (n) => (min === undefined || n >= min) && (max === undefined || n <= max),
      `must be between ${min ?? 'any'} and ${max ?? 'any'}`,
    );
  }
  return setting('number', schema, o, {
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
    ...(o.integer ? { integer: true } : {}),
    ...(o.step ? { step: o.step } : {}),
    ...(o.atMost ? { atMost: o.atMost } : {}),
  });
}

/** A whole number. */
export const int = (o: NumberOptions): Setting<number> => number({ ...o, integer: true });

/** A string without control characters, of at most MAX_STRING bytes;
 * multiline keeps line breaks and tabs; growing: the UIs offer a list of
 * values that grows (fonts, models, languages). */
export function text(o: Options<string> & { multiline?: boolean; growing?: boolean }): Setting<string> {
  const growing = o.growing ? { growing: true } : {};
  return o.multiline ? setting('string', multilineText, o, { multiline: true, ...growing }) : setting('string', plainText, o, growing);
}

type EnumOptions<V extends string> = Options<V> & {
  vocab?: string;
  control?: Control;
  growing?: boolean;
  inheritsFrom?: string;
  optionRequires?: Partial<Record<V, readonly Requirement[]>>;
};

/** One of values. */
export function enumOf<const V extends readonly [string, ...string[]]>(values: V, o: EnumOptions<V[number]>): Setting<V[number]> {
  const schema = z.enum(values, {
    error: (iss) => (typeof iss.input === 'string' ? `must be one of ${values.join(', ')}` : 'must be a string'),
  });
  if (o.inheritsFrom && !values.includes('inherit')) throw new Error(`settings: inheritsFrom needs an "inherit" value`);
  if (o.growing && o.control === 'segmented') throw new Error(`settings: a growing set of options cannot be segmented`);
  return setting('enum', schema as unknown as z.ZodType<V[number]>, o, {
    enum: values,
    ...(o.vocab ? { vocab: o.vocab } : {}),
    ...(o.control ? { control: o.control } : {}),
    ...(o.growing ? { growing: true } : {}),
    ...(o.inheritsFrom ? { inheritsFrom: o.inheritsFrom } : {}),
    ...(o.optionRequires && Object.keys(o.optionRequires).length
      ? { optionRequires: o.optionRequires as Readonly<Record<string, readonly Requirement[]>> }
      : {}),
  });
}

/** "#rrggbb", kept in lower case. */
export function color(o: Options<string>): Setting<string> {
  return setting('color', colorText, o);
}

type ListOptions = Options<string[]> & { length?: number };

function list(item: 'string' | 'color', o: ListOptions, options?: readonly string[]): Setting<string[]> {
  const { length } = o;
  const schema = z
    .array(z.unknown(), { error: 'must be a list' })
    .refine((a) => a.every((x) => typeof x === 'string'), 'items must be strings')
    .refine((a) => !length || a.length === length, `must have ${length} items`)
    .refine((a) => a.length <= MAX_ITEMS, 'too many items')
    .pipe(z.array(item === 'color' ? colorText : plainText));
  return setting('list', schema, o, { item, ...(length ? { length } : {}), ...(options?.length ? { options } : {}) });
}

/** A list of strings; options are those the UIs offer. */
export const stringList = (o: ListOptions & { options?: readonly string[] }): Setting<string[]> => list('string', o, o.options);

/** A list of colors. */
export const colorList = (o: ListOptions): Setting<string[]> => list('color', o);

/** value in the setting's canonical form, or why it is not one of its
 * values: the first issue, an item's with its position ("item 2: must be a
 * color #rrggbb"). */
export function validate(s: Setting, value: unknown): { ok: true; value: SettingValue } | { ok: false; why: string } {
  const r = s.schema.safeParse(value);
  if (r.success) return { ok: true, value: r.data };
  const issue = r.error.issues[0]!;
  return { ok: false, why: issue.path.length > 0 ? `item ${Number(issue.path[0]) + 1}: ${issue.message}` : issue.message };
}
