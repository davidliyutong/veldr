// Minimal i18n: t(key, vars) with English fallback. The locale comes from the
// appearance.language setting or the browser languages (setLocale, before
// the UI renders); changing the setting reloads the page that changed it.

import { en, type MessageKey, type Messages } from './en';
import { setLocale as setKitLocale } from './kit';
import { detectLocale, type Locale } from './shell';
import { zhCN } from './zh-CN';

export { detectLocale, type Locale };

const dicts: Record<Locale, Messages> = { en, 'zh-CN': zhCN };

/** The UI's languages: each named in itself (label), and the language tag
 * that names it in another language (localeName). */
export const locales: { id: Locale; label: string; tag: string }[] = [
  { id: 'en', label: 'English', tag: 'en' },
  { id: 'zh-CN', label: '简体中文', tag: 'zh-Hans' },
];

const browserLanguages = (): readonly string[] =>
  typeof navigator === 'undefined' ? [] : navigator.languages?.length ? navigator.languages : [navigator.language];

/** The language the system asks for (the browser's languages): what the
 * language setting's "auto" follows. */
export function systemLocale(): Locale {
  return detectLocale(null, browserLanguages());
}

/** A language of the UI named in the UI's own language ("Simplified
 * Chinese" in English, "英语" in Chinese), else in itself. */
export function localeName(id: string): string {
  const l = locales.find((x) => x.id === id);
  try {
    return new Intl.DisplayNames([locale], { type: 'language' }).of(l?.tag ?? id) ?? l?.label ?? id;
  } catch {
    return l?.label ?? id;
  }
}

export let locale: Locale = detectLocale(null, browserLanguages());

const localeListeners = new Set<() => void>();

/** Calls fn after the locale changes (the UI kit's UiProvider follows it);
 * returns what stops it. */
export function onLocaleChange(fn: () => void): () => void {
  localeListeners.add(fn);
  return () => void localeListeners.delete(fn);
}

function activate(next: Locale) {
  if (next === locale) return;
  locale = next;
  for (const fn of localeListeners) fn();
}

/** Uses the language setting ("auto" follows the browser). */
export function setLocale(setting: string) {
  activate(detectLocale(setting === 'auto' ? null : setting, browserLanguages()));
  setKitLocale(locale);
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

/** A message in the given locale. */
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
