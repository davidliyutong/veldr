// Minimal i18n: t(key, vars) with English fallback. The locale comes from the
// appearance.language setting or the browser languages (setLocale, before
// the UI renders); changing the setting reloads the page that changed it.

import { en, type MessageKey, type Messages } from './en';
import { zhCN } from './zh-CN';

export type Locale = 'en' | 'zh-CN';

const dicts: Record<Locale, Messages> = { en, 'zh-CN': zhCN };

export const locales: { id: Locale; label: string }[] = [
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

export let locale: Locale = detectLocale(null, browserLanguages());

/** Uses the language setting ("auto" follows the browser). */
export function setLocale(setting: string) {
  locale = detectLocale(setting === 'auto' ? null : setting, browserLanguages());
  if (typeof document !== 'undefined') document.documentElement.lang = locale;
}

/** Async counterpart matching `i18n/renderer.ts` for startup bootstrap. */
export async function loadLocale(setting: string): Promise<Locale> {
  setLocale(setting);
  return locale;
}
setLocale('auto');

export function t(key: MessageKey, vars?: Record<string, string | number>): string {
  return translate(locale, key, vars);
}

/** A message in the given locale (the desktop app's shell, which has no page locale). */
export function translate(l: Locale, key: MessageKey, vars?: Record<string, string | number>): string {
  let s: string = dicts[l][key] ?? en[key];
  if (vars) for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(String(v));
  return s;
}

/** Whether key is a message key (for keys built at runtime). */
export function hasMessage(key: string): key is MessageKey {
  return key in en;
}

export type { MessageKey };

/** The prefixes of a message key: `a` and `a.b` of `a.b.c`. */
type Prefixes<K extends string> = K extends `${infer Head}.${infer Rest}` ? Head | `${Head}.${Prefixes<Rest>}` : never;

/** A namespace of messages, under which keys are made at runtime (a
 * failure code's text: `files.error` of `files.error.<code>`, lib/api.ts
 * codeText); one that no key is under fails the build. */
export type MessageNamespace = Prefixes<MessageKey>;
