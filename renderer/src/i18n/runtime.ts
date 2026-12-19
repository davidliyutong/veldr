import { commandWindow } from '@workspace/ui/window';
import { detectLocale, localeName as displayName, messageCatalog, type MessagesByLocale } from '@workspace/ui/locale';
import { installMessages } from '@workspace/session-i18n';
import { locale, isLocaleReady, loadLocale as loadKit, setLocale as setKit } from '@workspace/ui/kit';
import type { MessageKey } from './en';

export { detectLocale, systemLocale, locales, type Locale } from '@workspace/ui/locale';
export { locale, onLocaleChange } from '@workspace/ui/kit';
export type { MessageKey };
export const localeName = (id: string) => displayName(id, locale);

function documentLanguage() {
  if (typeof commandWindow()?.document !== 'undefined') commandWindow().document.documentElement.lang = locale;
  return locale;
}

export function desktopMessages(sources: MessagesByLocale<MessageKey>) {
  const catalog = messageCatalog<MessageKey>(sources, installMessages);
  async function loadLocale(setting: string) {
    await loadKit(setting, catalog.load);
    return documentLanguage();
  }
  return {
    loadLocale,
    setLocale(setting: string) {
      const target = detectLocale(setting);
      if (!catalog.get(target) || !isLocaleReady(target)) return void loadLocale(target);
      setKit(target);
      documentLanguage();
    },
    translate: catalog.translate,
    t: (key: MessageKey, vars?: Record<string, string | number>) => catalog.translate(locale, key, vars),
    hasMessage(key: string): key is MessageKey {
      return Object.hasOwn(catalog.get(locale) ?? catalog.get('en') ?? {}, key);
    },
    loaded: catalog.loaded,
    reset() {
      catalog.clear();
      setKit('auto');
    },
  };
}
