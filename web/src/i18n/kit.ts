// The shared UI kit's i18n runtime (synchronous entry for tests and Node;
// Vite builds alias this to kit.renderer.ts so only the active language's
// small kit dictionary loads). The Cloud Portal and Mobile PWA import this
// module (through web/src/ui) without pulling in the desktop UI's full
// message catalog.
import { kitEn, type KitKey, type KitMessages } from './kit.en';
import { kitZhCN } from './kit.zh-CN';

export type Locale = 'en' | 'zh-CN';
export type { KitKey, KitMessages };

const dicts: Record<Locale, KitMessages> = { en: kitEn, 'zh-CN': kitZhCN };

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

/** Switches the kit's language ("auto" follows the browser). */
export function setLocale(setting: string) {
  activate(detectLocale(setting === 'auto' ? null : setting, browserLanguages()));
}

/** Async counterpart matching kit.renderer.ts for startup bootstrap. */
export async function loadLocale(setting: string): Promise<Locale> {
  setLocale(setting);
  return locale;
}
setLocale('auto');

export function t(key: KitKey, vars?: Record<string, string | number>): string {
  return translate(locale, key, vars);
}

export function translate(l: Locale, key: KitKey, vars?: Record<string, string | number>): string {
  let s: string = dicts[l][key] ?? kitEn[key];
  if (vars) for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(String(v));
  return s;
}
