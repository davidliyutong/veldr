import { isCloudAccountErrorCode, translateCloudAccountError, type CloudAccountErrorCode } from '@workspace/ui/cloudErrors';
import { setLocale as setKitLocale, translate as translateKit, type KitKey } from '@workspace/ui/kit';
import { en, type MobileMessageKey, type Messages } from './en.ts';
import { zhCN } from './zh-CN.ts';

import { detectLocale, systemLocale, formatMessage, type Locale } from '@workspace/ui/locale';
export { detectLocale, locales, type Locale } from '@workspace/ui/locale';

export type MessageKey = MobileMessageKey | KitKey | `error.${CloudAccountErrorCode}`;

const dicts: Record<Locale, Messages> = { en, 'zh-CN': zhCN };

let currentLocale: Locale = systemLocale();

export function getLocale(): Locale {
  return currentLocale;
}

export function setLocale(setting: string): Locale {
  currentLocale = detectLocale(setting);
  setKitLocale(currentLocale);
  if (typeof document !== 'undefined') document.documentElement.lang = currentLocale;
  return currentLocale;
}

export function translate(l: Locale, key: MessageKey, vars?: Record<string, string | number>): string {
  if (key in dicts[l]) return formatMessage(dicts[l][key as MobileMessageKey] ?? en[key as MobileMessageKey], vars);
  if (key.startsWith('error.')) {
    const code = key.slice('error.'.length);
    if (isCloudAccountErrorCode(code)) return translateCloudAccountError(l, code);
  }
  return translateKit(l, key as KitKey, vars);
}

export function t(key: MessageKey, vars?: Record<string, string | number>): string {
  return translate(currentLocale, key, vars);
}

export type { MobileMessageKey, Messages };
