import type { LocalizedLabel } from '@workspace/hub-contract/plugins';
import { commandWindow } from '@workspace/ui/window';
import {
  detectLocale,
  formatMessage,
  localeName as displayName,
  messageCatalog,
  type Locale,
  type MessagesByLocale,
} from '@workspace/ui/locale';
import { installMessages } from '@workspace/session-i18n';
import { locale, isLocaleReady, loadLocale as loadKit, setLocale as setKit } from '@workspace/ui/kit';
import type { MessageKey } from './en';

export { detectLocale, systemLocale, locales, type Locale } from '@workspace/ui/locale';
export { locale, onLocaleChange } from '@workspace/ui/kit';
export type { MessageKey };
export const localeName = (id: string) => displayName(id, locale);

// The only keys outside the build-time dictionaries belong to the
// installed package registration that supplied their translations.
const packageLabels = new Map<MessageKey, LocalizedLabel>();
export function packageLabel(key: string, label: LocalizedLabel, exact = false) {
  const id = (exact ? key : 'installed.' + key) as MessageKey;
  packageLabels.set(id, label);
  return {
    id,
    dispose() {
      if (packageLabels.get(id) === label) packageLabels.delete(id);
    },
  };
}

function packageText(language: Locale, key: MessageKey) {
  const label = packageLabels.get(key);
  return label?.[language] ?? label?.en;
}

function documentLanguage() {
  if (typeof commandWindow()?.document !== 'undefined') commandWindow().document.documentElement.lang = locale;
  return locale;
}

export function desktopMessages(sources: MessagesByLocale<MessageKey>) {
  // Session error formatters must see labels added or removed after locale load.
  const catalog = messageCatalog<MessageKey>(sources, (language, messages) =>
    installMessages(language, messages, (key) => packageText(language, key as MessageKey)),
  );
  async function loadLocale(setting: string) {
    await loadKit(setting, catalog.load);
    return documentLanguage();
  }
  const translate = (language: Locale, key: MessageKey, vars?: Record<string, string | number>) => {
    const text = packageText(language, key);
    return text === undefined ? catalog.translate(language, key, vars) : formatMessage(text, vars);
  };
  return {
    loadLocale,
    setLocale(setting: string) {
      const target = detectLocale(setting);
      if (!catalog.get(target) || !isLocaleReady(target)) return void loadLocale(target);
      setKit(target);
      documentLanguage();
    },
    translate,
    t: (key: MessageKey, vars?: Record<string, string | number>) => translate(locale, key, vars),
    hasMessage(key: string): key is MessageKey {
      return packageLabels.has(key as MessageKey) || Object.hasOwn(catalog.get(locale) ?? catalog.get('en') ?? {}, key);
    },
    loaded: catalog.loaded,
    reset() {
      catalog.clear();
      setKit('auto');
    },
  };
}
