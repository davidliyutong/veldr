import { isCloudAccountErrorCode, translateCloudAccountError, type CloudAccountErrorCode } from '@workspace/ui/cloudErrors';
import {
  isLocaleReady,
  loadLocale as loadKit,
  locale as kitLocale,
  setLocale as setKitLocale,
  translate as translateKit,
  type KitKey,
} from '@workspace/ui/kit';
import { detectLocale, formatMessage, messageCatalog, systemLocale, type Locale, type MessagesByLocale } from '@workspace/ui/locale';
import type { MobileMessageKey, Messages } from './en.ts';

export { detectLocale, locales, type Locale } from '@workspace/ui/locale';
export type { MobileMessageKey, Messages };

export type MessageKey = MobileMessageKey | KitKey | `error.${CloudAccountErrorCode}`;

export function mobileMessages(sources: MessagesByLocale<MobileMessageKey>) {
  const catalog = messageCatalog<MobileMessageKey>(sources);
  let currentLocale: Locale = systemLocale();

  function applyLocale(next: Locale): Locale {
    currentLocale = next;
    setKitLocale(next);
    if (typeof document !== 'undefined') document.documentElement.lang = next;
    return next;
  }

  async function loadLocale(setting: string, prepare?: (language: Locale) => Promise<unknown>): Promise<Locale> {
    const next = await loadKit(setting, async (language) => {
      await Promise.all([catalog.load(language), prepare?.(language)]);
    });
    if (catalog.get(next)) {
      currentLocale = next;
      if (typeof document !== 'undefined') document.documentElement.lang = next;
    }
    return currentLocale;
  }

  function translate(l: Locale, key: MessageKey, vars?: Record<string, string | number>): string {
    const own = catalog.get(l);
    if (own && Object.hasOwn(own, key)) return formatMessage(own[key as MobileMessageKey], vars);
    const fallback = l !== 'en' ? catalog.get('en') : undefined;
    if (fallback && Object.hasOwn(fallback, key)) return formatMessage(fallback[key as MobileMessageKey], vars);
    if (key.startsWith('error.')) {
      const code = key.slice('error.'.length);
      if (isCloudAccountErrorCode(code)) return translateCloudAccountError(l, code);
    }
    return translateKit(l, key as KitKey, vars);
  }

  return {
    getLocale: () => currentLocale,
    loadLocale,
    setLocale(setting: string): Locale {
      const next = detectLocale(setting);
      if (!catalog.get(next) || !isLocaleReady(next)) {
        void loadLocale(next);
        return currentLocale;
      }
      return applyLocale(next);
    },
    translate,
    t: (key: MessageKey, vars?: Record<string, string | number>) => translate(currentLocale, key, vars),
    loaded: catalog.loaded,
    reset() {
      catalog.clear();
      currentLocale = systemLocale();
      if (kitLocale !== currentLocale) setKitLocale(currentLocale);
    },
  };
}
