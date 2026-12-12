// Checking what is typed into an inline form
// (docs/features/52-ui-components.md): each field says what is wrong with it
// as it is typed, under it, and the hub's refusals come back to the field
// they are about.
//
// The hub answers a failure with a code (its words are the UI's), and only
// the feature that asked knows which of its fields a code concerns and what
// would do instead: a feature registers that here (registerFieldErrors),
// by code, optionally in a scope of its own (the form's errorScope) when the
// same code means another field elsewhere. A mapping may offer a fix the
// user applies with one press ("3000 is forwarded by jupyter · Use 3001"):
// the values it puts in the fields. A code nothing maps stays the form's
// (its message under the form).
import { t } from '../i18n/kit';

/** What is wrong with a field, or with the form when field is unset, and
 * what would do instead. */
export interface FieldError {
  /** The field it is about (its name); unset for the whole form. */
  field?: string;
  message: string;
  /** A fix the user can apply: its label ("Use 3001") and the values it
   * puts in the fields. */
  fix?: FieldFix;
}

export interface FieldFix {
  label: string;
  values: Readonly<Record<string, string>>;
}

/** What a failure the hub returned says: its code, and what it gave with it
 * (the port, who holds it) or the request carried. */
export interface FieldErrorContext {
  code: string;
  params: Readonly<Record<string, unknown>>;
  /** The values that were submitted. */
  values: Readonly<Record<string, string>>;
}

/** Maps a code to the fields it concerns; none when it concerns no field
 * this time. */
export type FieldErrorMapper = (ctx: FieldErrorContext) => FieldError | readonly FieldError[] | undefined;

const mappers = new Map<string, FieldErrorMapper>();
const keyOf = (code: string, scope?: string) => (scope ? `${scope}:${code}` : code);

/** Registers what a code means for a form's fields, in scope (a form's
 * errorScope) or for every form; returns the removal. */
export function registerFieldErrors(code: string, map: FieldErrorMapper, scope?: string): () => void {
  const key = keyOf(code, scope);
  mappers.set(key, map);
  return () => {
    if (mappers.get(key) === map) mappers.delete(key);
  };
}

/** The errors a code means for the fields: its scope's mapping, else the
 * one for every form; [] when none maps it. */
export function fieldErrors(
  code: string,
  params: Readonly<Record<string, unknown>> = {},
  values: Readonly<Record<string, string>> = {},
  scope?: string,
): FieldError[] {
  const map = (scope && mappers.get(keyOf(code, scope))) || mappers.get(code);
  const out = map?.({ code, params, values });
  return out === undefined ? [] : Array.isArray(out) ? [...(out as readonly FieldError[])] : [out as FieldError];
}

/** The code and params of a failure: an error the hub's client made (its
 * code, its params or details), or none. */
export function failureCode(e: unknown): { code: string; params: Record<string, unknown> } | undefined {
  if (!e || typeof e !== 'object') return undefined;
  const o = e as { code?: unknown; params?: unknown; detail?: unknown };
  if (typeof o.code !== 'string' || !o.code) return undefined;
  const params = o.params && typeof o.params === 'object' ? { ...(o.params as Record<string, unknown>) } : {};
  if (typeof o.detail === 'string' && !('detail' in params)) params.detail = o.detail;
  return { code: o.code, params };
}

/** Checks a field's value as typed: what is wrong, or nothing. */
export type Validator = (value: string, values: Readonly<Record<string, string>>) => string | undefined;

/** The kit's common checks; a field may also take a function of its own. */
export const validators = {
  /** Something must be typed (white space is nothing). */
  required: (): Validator => (v) => (v.trim() ? undefined : t('ui.valid.required')),
  /** A number (a whole one with integer) within min and max. */
  number:
    (o: { min?: number; max?: number; integer?: boolean } = {}): Validator =>
    (v) => {
      const s = v.trim();
      if (!s) return undefined;
      const n = Number(s);
      if (!Number.isFinite(n)) return t('ui.valid.number');
      if (o.integer && !Number.isInteger(n)) return t('ui.valid.integer');
      if (o.min !== undefined && o.max !== undefined && (n < o.min || n > o.max)) return t('ui.valid.range', { min: o.min, max: o.max });
      if (o.min !== undefined && n < o.min) return t('ui.valid.min', { min: o.min });
      if (o.max !== undefined && n > o.max) return t('ui.valid.max', { max: o.max });
      return undefined;
    },
  /** A TCP port: a whole number from 1 to 65535. */
  port: (): Validator => validators.number({ min: 1, max: 65535, integer: true }),
} as const;
