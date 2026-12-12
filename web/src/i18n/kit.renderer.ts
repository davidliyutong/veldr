// Browser runtime for the shared UI kit's messages: dynamically imports only
// the active kit locale chunk (`kit.en.ts` or `kit.zh-CN.ts`), keeping both
// the inactive language and the desktop UI's full catalog out of the Cloud
// Portal and Mobile PWA startup bundles. Vite aliases `i18n/kit.ts` here.
import type { KitKey, KitMessages } from './kit.en';

export type Locale = 'en' | 'zh-CN';
export type { KitKey, KitMessages };

const SUPPORTED: Record<Locale, true> = { en: true, 'zh-CN': true };

const loaders: Record<Locale, () => Promise<KitMessages>> = {
  en: () => import('./kit.en').then((m) => m.kitEn),
  'zh-CN': () => import('./kit.zh-CN').then((m) => m.kitZhCN),
};

const dicts: Partial<Record<Locale, KitMessages>> = {};
const inflight = new Map<Locale, Promise<KitMessages>>();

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
  typeof navigator === 'undefined'
    ? []
    : navigator.languages?.length
      ? navigator.languages
      : navigator.language
        ? [navigator.language]
        : [];

export let locale: Locale = detectLocale(null, browserLanguages());

const localeListeners = new Set<() => void>();

/** Calls fn after the kit's locale changes (UiProvider follows it); returns
 * what stops it. */
export function onLocaleChange(fn: () => void): () => void {
  localeListeners.add(fn);
  return () => void localeListeners.delete(fn);
}

function activate(next: Locale) {
  if (next === locale) return;
  locale = next;
  for (const fn of localeListeners) fn();
}

function fetchDict(l: Locale): Promise<KitMessages> {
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

/** Loads the active kit locale chunk dynamically and activates it before first paint. */
export async function loadLocale(setting: string): Promise<Locale> {
  const target = detectLocale(setting === 'auto' ? null : setting, browserLanguages());
  activate(target);
  try {
    await fetchDict(target);
  } catch {
    if (target !== 'en') {
      activate('en');
      await fetchDict('en').catch(() => undefined);
    }
  }
  return locale;
}

/** Updates the active kit locale synchronously and triggers loading its chunk if absent. */
export function setLocale(setting: string) {
  const target = detectLocale(setting === 'auto' ? null : setting, browserLanguages());
  activate(target);
  if (!dicts[target]) void fetchDict(target).catch(() => undefined);
}

export function t(key: KitKey, vars?: Record<string, string | number>): string {
  return translate(locale, key, vars);
}

export function translate(l: Locale, key: KitKey, vars?: Record<string, string | number>): string {
  const dict = dicts[l] ?? dicts.en;
  let s: string = dict?.[key] ?? dicts.en?.[key] ?? key;
  if (vars) for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(String(v));
  return s;
}

/** Returns which kit locale bundles have been dynamically loaded (for tests). */
export function loadedKitLocales(): Locale[] {
  return Object.keys(dicts) as Locale[];
}

/** Resets loaded kit locale cache (for tests). */
export function resetKitRendererI18nForTests() {
  for (const k of Object.keys(dicts) as Locale[]) delete dicts[k];
  inflight.clear();
  locale = detectLocale(null, browserLanguages());
}
