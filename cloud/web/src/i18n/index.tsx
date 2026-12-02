import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { ApiError } from '../api/client.ts';
import { storage } from '../brand.ts';
import { en, type MessageKey, type Messages } from './en.ts';
import { zhCN } from './zh-CN.ts';

export type Locale = 'en' | 'zh-CN';

const dicts: Record<Locale, Messages> = {
  en,
  'zh-CN': zhCN,
};

export const LOCALES: readonly { readonly id: Locale; readonly label: string; readonly short: string }[] = [
  { id: 'en', label: 'English', short: 'EN' },
  { id: 'zh-CN', label: '简体中文', short: '中文' },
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

export function translate(locale: Locale, key: MessageKey, vars?: Record<string, string | number>): string {
  let out = dicts[locale][key] ?? en[key];
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      out = out.split(`{${k}}`).join(String(v));
    }
  }
  return out;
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
  setLocale: (next: Locale) => void;
  t: (key: MessageKey, vars?: Record<string, string | number>) => string;
  errMsg: (err: unknown) => string;
  errCode: (code: string) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({ children, initialLocale }: { children: ReactNode; initialLocale?: Locale }) {
  const [locale, setLocaleState] = useState<Locale>(() => initialLocale ?? detectLocale(storage.get('locale'), browserLanguages()));

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.lang = locale;
    }
  }, [locale]);

  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next);
    storage.set('locale', next);
  }, []);

  const value = useMemo<I18nContextValue>(
    () => ({
      locale,
      setLocale,
      t: (key, vars) => translate(locale, key, vars),
      errMsg: (err) => formatErrorMessage(locale, err),
      errCode: (code) => translateErrorCode(locale, code),
    }),
    [locale, setLocale],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) throw new Error('useI18n must be used within I18nProvider');
  return ctx;
}

export type { MessageKey, Messages };
