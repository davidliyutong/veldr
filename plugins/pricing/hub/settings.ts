import { defineModule, stringList, type Setting } from '../../../backend/kernel/config/settings/index.ts';
import { parsePrices } from '../shared/index.ts';

export const PricingKey = {
  Prices: 'pricing.prices',
} as const;

function validPrices(lines: string[]): string | undefined {
  try {
    parsePrices(lines);
    return undefined;
  } catch (e) {
    return (e as Error).message;
  }
}

const section = 'pricing';

const defs: Record<string, Setting> = {
  [PricingKey.Prices]: stringList({
    owner: 'backend',
    default: [],
    section,
    group: 'pricingCustom',
    order: 10,
    check: validPrices,
  }),
};

export const settings = defineModule({
  sections: [{ id: section, order: 79, domain: 'ai', plugin: 'pricing' }],
  settings: defs,
});
