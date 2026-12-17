// Settings module for the Model Pricing plugin (section "pricing", domain "ai").
//
// Air-gap default: `pricing.url` defaults to `''` and `pricing.autoUpdate`
// defaults to `false`, so zero outbound network requests occur until an
// administrator explicitly configures a public HTTPS signed price table URL.
import { bool, defineModule, stringList, text, type Setting } from '../../../backend/kernel/config/settings/index.ts';
import { strictUrlRefusal } from '../../../backend/shared/lib/http.ts';
import { parsePrices } from '../shared/index.ts';

export const PricingKey = {
  Prices: 'pricing.prices',
  Url: 'pricing.url',
  AutoUpdate: 'pricing.autoUpdate',
} as const;

function validPrices(lines: string[]): string | undefined {
  try {
    parsePrices(lines);
    return undefined;
  } catch (e) {
    return (e as Error).message;
  }
}

function checkPricingUrl(v: string): string | undefined {
  if (v === '') return undefined;
  return strictUrlRefusal(v, { label: 'pricing URL' });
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
  [PricingKey.Url]: text({
    owner: 'backend',
    default: '',
    section,
    group: 'pricingUpdates',
    order: 20,
    advanced: true,
    check: checkPricingUrl,
  }),
  [PricingKey.AutoUpdate]: bool({
    owner: 'backend',
    default: false,
    section,
    group: 'pricingUpdates',
    order: 21,
  }),
};

export const settings = defineModule({
  sections: [{ id: section, order: 79, domain: 'ai', plugin: 'pricing' }],
  settings: defs,
});
