import { en, type MessageKey, type Messages } from './en.ts';
import { zhCN } from './zh-CN.ts';

export type Locale = 'en' | 'zh-CN';

const dicts: Record<Locale, Messages> = { en, 'zh-CN': zhCN };

export const locales: readonly { readonly id: Locale; readonly label: string }[] = [
  { id: 'en', label: 'English' },
  { id: 'zh-CN', label: '简体中文' },
];

export function detectLocale(saved: string | null, languages: readonly string[]): Locale {
  if (saved && saved in dicts) return saved as Locale;
  for (const l of languages) {
    const x = l.toLowerCase();
    if (x.startsWith('zh')) return 'zh-CN';
    if (x.startsWith('en')) return 'en';
  }
  return 'en';
}

const browserLanguages = (): readonly string[] =>
  typeof navigator === 'undefined' ? [] : navigator.languages?.length ? navigator.languages : [navigator.language];

let currentLocale: Locale = detectLocale(null, browserLanguages());

export function getLocale(): Locale {
  return currentLocale;
}

export function setLocale(setting: string): Locale {
  currentLocale = detectLocale(setting === 'auto' ? null : setting, browserLanguages());
  if (typeof document !== 'undefined') document.documentElement.lang = currentLocale;
  return currentLocale;
}

export function translate(l: Locale, key: MessageKey, vars?: Record<string, string | number>): string {
  let s: string = dicts[l][key] ?? en[key];
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      s = s.split(`{${k}}`).join(String(v));
    }
  }
  return s;
}

export function t(key: MessageKey, vars?: Record<string, string | number>): string {
  return translate(currentLocale, key, vars);
}

export type { MessageKey, Messages };
