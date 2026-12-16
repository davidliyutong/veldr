import { en, type MessageKey, type Messages } from './en.ts';
import { zhCN } from './zh-CN.ts';

import { detectLocale, systemLocale, formatMessage, type Locale } from '@workspace/ui/locale';
export { detectLocale, locales, type Locale } from '@workspace/ui/locale';

const dicts: Record<Locale, Messages> = { en, 'zh-CN': zhCN };

let currentLocale: Locale = systemLocale();

export function getLocale(): Locale {
  return currentLocale;
}

export function setLocale(setting: string): Locale {
  currentLocale = detectLocale(setting);
  if (typeof document !== 'undefined') document.documentElement.lang = currentLocale;
  return currentLocale;
}

export function translate(l: Locale, key: MessageKey, vars?: Record<string, string | number>): string {
  return formatMessage(dicts[l][key] ?? en[key], vars);
}

export function t(key: MessageKey, vars?: Record<string, string | number>): string {
  return translate(currentLocale, key, vars);
}

export type { MessageKey, Messages };
