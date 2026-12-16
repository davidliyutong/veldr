// User overrides are single tiers. The price book's context steps, aliases
// and one-hour cache rates are unavailable in the editable setting.
export const MAX_PRICES = 50;
export const PRICE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,99}$/;
export const MAX_RATE = 10000;
const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

export function priceFields(line: string) {
  return line.split(/[\s\u0085]+/).filter(Boolean);
}

export function validRate(text: string) {
  const n = Number(text);
  return NUMBER.test(text) && n >= 0 && n <= MAX_RATE;
}
