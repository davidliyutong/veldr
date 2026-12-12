// The portal's messages (en.ts, zh-CN.ts) and the language they are in. The
// web UI's kit the portal draws with speaks its own small dictionary
// (web/src/i18n/kit), whose bundle of the language shown is loaded before the
// portal shows it (main.tsx), and again when the user picks another, so the
// kit's words and the portal's are always one language.
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { loadLocale as loadKitLocale, setLocale as setKitLocale } from '../../../../web/src/i18n/kit.ts';
import { ApiError } from '../api/client.ts';
import { storage } from '../brand.ts';
import { en, type MessageKey, type Messages } from './en.ts';
import { zhCN } from './zh-CN.ts';

export type Locale = 'en' | 'zh-CN';
/** What the user chose: a language, or the browser's ('auto'). */
export type LanguageChoice = 'auto' | Locale;

const dicts: Record<Locale, Messages> = {
  en,
  'zh-CN': zhCN,
};

/** The portal's languages, each named in itself and by its language tag
 * (to name it in another language). */
export const LOCALES: readonly { readonly id: Locale; readonly label: string; readonly tag: string }[] = [
  { id: 'en', label: 'English', tag: 'en' },
  { id: 'zh-CN', label: '简体中文', tag: 'zh-Hans' },
];

export function detectLocale(saved: string | null, languages: readonly string[]): Locale {
  if (saved && saved in dicts) return saved as Locale;
  for (const l of languages) {
    const lower = l.toLowerCase();
    if (lower.startsWith('zh')) return 'zh-CN';
    if (lower.startsWith('en')) return 'en';
  }
  return 'en';
}

function browserLanguages(): readonly string[] {
  if (typeof navigator === 'undefined') return [];
  if (navigator.languages && navigator.languages.length > 0) return navigator.languages;
  return navigator.language ? [navigator.language] : [];
}

/** The language the browser asks for: what 'auto' follows. */
export const systemLocale = (): Locale => detectLocale(null, browserLanguages());

/** The choice this browser keeps ('auto' when it keeps none). */
export function readLanguageChoice(): LanguageChoice {
  const saved = storage.get('locale');
  return saved && saved in dicts ? (saved as Locale) : 'auto';
}

export const resolveLocale = (choice: LanguageChoice): Locale => (choice === 'auto' ? systemLocale() : choice);

/** Loads the kit's messages of the language this browser shows and gives
 * that language (main.tsx, before the first paint). */
export async function bootLocale(): Promise<Locale> {
  const locale = resolveLocale(readLanguageChoice());
  await loadKitLocale(locale).catch(() => undefined);
  return locale;
}

export function translate(locale: Locale, key: MessageKey, vars?: Record<string, string | number>): string {
  let out = dicts[locale][key] ?? en[key];
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      out = out.split(`{${k}}`).join(String(v));
    }
  }
  return out;
}

/** A language named in the given one ("Simplified Chinese" in English),
 * else in itself. */
export function localeName(id: Locale, inLocale: Locale): string {
  const l = LOCALES.find((x) => x.id === id)!;
  try {
    return new Intl.DisplayNames([inLocale], { type: 'language' }).of(l.tag) ?? l.label;
  } catch {
    return l.label;
  }
}

export function formatErrorMessage(locale: Locale, err: unknown): string {
  if (err instanceof ApiError) {
    const errKey = `err.${err.code}` as MessageKey;
    if (errKey in dicts[locale]) {
      return translate(locale, errKey);
    }
    return err.message || err.code;
  }
  if (err instanceof Error && err.message) return err.message;
  return translate(locale, 'err.internal');
}

export function translateErrorCode(locale: Locale, code: string): string {
  const errKey = `err.${code}` as MessageKey;
  if (errKey in dicts[locale]) return translate(locale, errKey);
  return code;
}

interface I18nContextValue {
  locale: Locale;
  choice: LanguageChoice;
  /** Shows the portal in another language, once the kit's words of it are
   * there. */
  setLanguage: (next: LanguageChoice) => Promise<void>;
  t: (key: MessageKey, vars?: Record<string, string | number>) => string;
  errMsg: (err: unknown) => string;
  errCode: (code: string) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({ children, initialLocale }: { children: ReactNode; initialLocale?: Locale }) {
  const [choice, setChoice] = useState<LanguageChoice>(() => initialLocale ?? readLanguageChoice());
  const locale = resolveLocale(choice);
  // The kit's words in the same language from the first render (they are
  // loaded by then: main.tsx, or the tests' synchronous messages).
  useState(() => setKitLocale(locale));

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.lang = locale;
    }
  }, [locale]);

  const setLanguage = useCallback(async (next: LanguageChoice) => {
    await loadKitLocale(resolveLocale(next)).catch(() => undefined);
    setChoice(next);
    if (next === 'auto') storage.remove('locale');
    else storage.set('locale', next);
  }, []);

  const value = useMemo<I18nContextValue>(
    () => ({
      locale,
      choice,
      setLanguage,
      t: (key, vars) => translate(locale, key, vars),
      errMsg: (err) => formatErrorMessage(locale, err),
      errCode: (code) => translateErrorCode(locale, code),
    }),
    [locale, choice, setLanguage],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) throw new Error('useI18n must be used within I18nProvider');
  return ctx;
}

export type { MessageKey, Messages };
