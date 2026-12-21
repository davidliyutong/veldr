import {
  RuleLimit,
  Stopped,
  compileIgnore,
  isIgnored,
  readRules,
  type Calls,
  type IgnoreRule,
} from '../../../backend/machine/sys/ignore.ts';

type Field = 'generated' | 'vendored';
export type Attributes = Record<Field, IgnoreRule[]>;

/** The last assignment wins for each attribute independently. A false
 * or reset attribute reverses an inherited exclusion. */
export async function attributes(dir: string, base: string, parent: Attributes, w: Calls): Promise<Attributes> {
  const text = await readRules(dir, '.gitattributes', w);
  if (!text) return parent;
  const result = { generated: [...parent.generated], vendored: [...parent.vendored] };
  for (const raw of text.split('\n')) {
    const [pattern, ...values] = raw.trim().split(/\s+/);
    if (!pattern || /^[!#]/.test(pattern) || pattern.endsWith('/')) continue;
    if (w.stopped()) throw new Stopped();
    const rule = compileIgnore(pattern, base);
    if (!rule) continue;
    for (const value of values) {
      const m = /^([-!]?)linguist-(generated|vendored)(?:=(false|true))?$/.exec(value);
      if (m && --w.rulesLeft < 0) throw new RuleLimit();
      if (m) result[m[2] as Field].push({ ...rule, negate: !!m[1] || m[3] === 'false' });
    }
  }
  return result;
}

export function excludedBy(rel: string, name: string, state: Attributes): Field | undefined {
  for (const key of ['generated', 'vendored'] as const) if (isIgnored(rel, name, false, state[key])) return key;
}
