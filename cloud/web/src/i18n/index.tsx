// The portal's messages (en.ts, zh-CN.ts) and the language they are in. The
// web UI's kit the portal draws with speaks its own small dictionary
// (packages/ui/src/i18n/kit), whose bundle of the language shown is loaded before the
// portal shows it (main.tsx), and again when the user picks another, so the
// kit's words and the portal's are always one language.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { isCloudAccountErrorCode, translateCloudAccountError, type CloudAccountErrorCode } from '@workspace/ui/cloudErrors';
import { loadLocale as loadKitLocale, setLocale as setKitLocale, translate as translateKit, type KitKey } from '@workspace/ui/kit';
import { ApiError } from '../api/client.ts';
import { storage } from '../brand.ts';
import { en, type PortalMessageKey, type Messages } from './en.ts';
import { zhCN } from './zh-CN.ts';

import { isLocale, resolveLocale, formatMessage, type LanguageChoice, type Locale } from '@workspace/ui/locale';
export {
  systemLocale,
  localeName,
  locales as LOCALES,
  detectLocale,
  resolveLocale,
  type LanguageChoice,
  type Locale,
} from '@workspace/ui/locale';

export type MessageKey = PortalMessageKey | KitKey | `err.${CloudAccountErrorCode}`;

const dicts: Record<Locale, Messages> = {
  en,
  'zh-CN': zhCN,
};

/** The choice this browser keeps ('auto' when it keeps none). */
export function readLanguageChoice(): LanguageChoice {
  const saved = storage.get('locale');
  return isLocale(saved) ? saved : 'auto';
}

/** Loads the kit's messages of the language this browser shows and gives
 * that language (main.tsx, before the first paint). */
export async function bootLocale(): Promise<Locale> {
  const locale = resolveLocale(readLanguageChoice());
  return loadKitLocale(locale);
}

export function translate(locale: Locale, key: MessageKey, vars?: Record<string, string | number>): string {
  if (key in dicts[locale]) return formatMessage(dicts[locale][key as PortalMessageKey] ?? en[key as PortalMessageKey], vars);
  if (key.startsWith('err.')) {
    const code = key.slice('err.'.length);
    if (isCloudAccountErrorCode(code)) return translateCloudAccountError(locale, code);
  }
  return translateKit(locale, key as KitKey, vars);
}

export function formatErrorMessage(locale: Locale, err: unknown): string {
  if (err instanceof ApiError) {
    if (isCloudAccountErrorCode(err.code)) {
      return translateCloudAccountError(locale, err.code);
    }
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
  if (isCloudAccountErrorCode(code)) return translateCloudAccountError(locale, code);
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
  const [choice, setChoice] = useState<LanguageChoice>(() => {
    const saved = readLanguageChoice();
    return initialLocale && initialLocale !== resolveLocale(saved) ? initialLocale : saved;
  });
  const locale = resolveLocale(choice);
  // The kit's words in the same language from the first render (they are
  // loaded by then: main.tsx, or the tests' synchronous messages).
  useState(() => setKitLocale(locale));

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.lang = locale;
    }
  }, [locale]);

  const selection = useRef(0);
  const setLanguage = useCallback(async (next: LanguageChoice) => {
    const token = ++selection.current;
    const target = resolveLocale(next);
    const loaded = await loadKitLocale(target);
    if (token !== selection.current || loaded !== target) return;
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

export type { PortalMessageKey, Messages };
