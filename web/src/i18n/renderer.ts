// The renderer's i18n runtime: dynamically imports only the active locale
// bundle (`en.ts` or `zh-CN.ts`) so the inactive language stays out of the
// startup bundle and is never parsed. `vite.config.ts` aliases
// `src/i18n/index.ts` here for the UI's build, while the desktop shell (Node)
// and unit tests keep the synchronous `src/i18n/index.ts` entry.

import type { MessageKey, Messages } from './en';
import { loadLocale as loadKitLocale, setLocale as setKitLocale } from './kit';

export type Locale = 'en' | 'zh-CN';

/** The UI's languages: each named in itself (label), and the language tag
 * that names it in another language (localeName). */
export const locales: { id: Locale; label: string; tag: string }[] = [
  { id: 'en', label: 'English', tag: 'en' },
  { id: 'zh-CN', label: '简体中文', tag: 'zh-Hans' },
];

const SUPPORTED: Record<Locale, true> = { en: true, 'zh-CN': true };

const loaders: Record<Locale, () => Promise<Messages>> = {
  en: () => import('./en').then((m) => m.en),
  'zh-CN': () => import('./zh-CN').then((m) => m.zhCN),
};

const dicts: Partial<Record<Locale, Messages>> = {};
const inflight = new Map<Locale, Promise<Messages>>();

export function detectLocale(saved: string | null, languages: readonly string[]): Locale {
  if (saved && saved in SUPPORTED) return saved as Locale;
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

function fetchDict(l: Locale): Promise<Messages> {
  const existing = dicts[l];
  if (existing) return Promise.resolve(existing);
  let p = inflight.get(l);
  if (!p) {
    p = loaders[l]()
      .then((dict) => {
        dicts[l] = dict;
        inflight.delete(l);
        return dict;
      })
      .catch((err) => {
        inflight.delete(l);
        throw err;
      });
    inflight.set(l, p);
  }
  return p;
}

/** Loads the active locale chunk dynamically and activates it before first paint. */
export async function loadLocale(setting: string): Promise<Locale> {
  const target = detectLocale(setting === 'auto' ? null : setting, browserLanguages());
  activate(target);
  if (typeof document !== 'undefined') document.documentElement.lang = target;
  try {
    await Promise.all([fetchDict(target), loadKitLocale(target)]);
  } catch {
    if (target !== 'en') {
      activate('en');
      await Promise.all([fetchDict('en'), loadKitLocale('en')]).catch(() => undefined);
    }
  }
  return locale;
}

/** Updates the active locale synchronously and triggers loading its chunk if absent. */
export function setLocale(setting: string) {
  const target = detectLocale(setting === 'auto' ? null : setting, browserLanguages());
  activate(target);
  setKitLocale(target);
  if (typeof document !== 'undefined') document.documentElement.lang = target;
  if (!dicts[target]) void fetchDict(target).catch(() => undefined);
}

export function t(key: MessageKey, vars?: Record<string, string | number>): string {
  return translate(locale, key, vars);
}

export function translate(l: Locale, key: MessageKey, vars?: Record<string, string | number>): string {
  const dict = dicts[l] ?? dicts.en;
  let s: string = dict?.[key] ?? dicts.en?.[key] ?? key;
  if (vars) for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(String(v));
  return s;
}

export function hasMessage(key: string): key is MessageKey {
  const dict = dicts[locale] ?? dicts.en;
  return !!dict && key in dict;
}

/** Returns which locale bundles have been dynamically loaded (for tests). */
export function loadedLocales(): Locale[] {
  return Object.keys(dicts) as Locale[];
}

/** Resets loaded locale cache (for tests). */
export function resetRendererI18nForTests() {
  for (const k of Object.keys(dicts) as Locale[]) delete dicts[k];
  inflight.clear();
  locale = detectLocale(null, browserLanguages());
}

export type { MessageKey };
