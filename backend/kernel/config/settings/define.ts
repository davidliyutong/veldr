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

import type {
  Control,
  Requirement,
  Scope,
  Section,
  SettingFields,
  SettingOwner,
  SettingPlacement,
  SettingTarget,
  SettingType,
  SettingValue,
} from '../../../../packages/hub-contract/src/settings.ts';
export {
  DOMAINS,
  domainOf,
  type Control,
  type Domain,
  type Effect,
  type Entity,
  type Requirement,
  type Scope,
  type Section,
  type SettingOwner,
  type SettingType,
  type SettingValue,
} from '../../../../packages/hub-contract/src/settings.ts';

export type Placement = SettingPlacement &
  Pick<SettingFields, 'section' | 'group' | 'flag' | 'requires' | 'effect' | 'advanced' | 'entity'> & {
    order?: number;
    /** Help text for the CLI flag, kept on the hub. */
    usage?: string;
  };

export type Setting<T extends SettingValue = SettingValue> = SettingFields<T> &
  Readonly<SettingTarget> & {
    readonly schema: z.ZodType<T>;
    readonly usage?: string;
  };

/** Also validate declarations supplied through untyped module boundaries. */
export function settingTarget(owner: SettingOwner, scope: Scope): SettingTarget {
  if (owner === 'backend') return { owner, scope };
  if (owner !== 'ui') throw new Error(`settings: invalid owner ${String(owner)}`);
  if (scope !== 'app') throw new Error(`settings: UI-owned setting must have scope 'app' (got ${scope})`);
  return { owner, scope };
}

/** A setting's value type. */
export type ValueOf<D> = D extends Setting<infer T> ? T : never;

/** Settings by key ("terminal.fontSize"). */
export type Defs = { readonly [key: string]: Setting };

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
  extra: Partial<SettingFields<T>> = {},
): Setting<T> {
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
    ...settingTarget(o.owner, o.scope ?? 'app'),
    section: o.section,
    order: o.order ?? 0,
    ...(o.group ? { group: o.group } : {}),
    ...(o.flag ? { flag: o.flag, usage: o.usage ?? '' } : {}),
    ...(o.requires?.length ? { requires: o.requires } : {}),
    ...(o.effect ? { effect: o.effect } : {}),
    ...(o.advanced ? { advanced: true } : {}),
    ...(o.entity ? { entity: o.entity } : {}),
    ...extra,
  };
}

const booleanValue = z.boolean({ error: 'must be true or false' });
export function bool(o: Options<boolean>): Setting<boolean> {
  return setting('bool', booleanValue, o);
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
