import { desktopMessages } from './runtime';
export { detectLocale, systemLocale, locales, localeName, locale, onLocaleChange, type Locale, type MessageKey } from './runtime';

export const {
  loadLocale,
  setLocale,
  t,
  translate,
  hasMessage,
  loaded: loadedLocales,
  reset: resetRendererI18nForTests,
} = desktopMessages({
  en: () => import('./en').then((m) => m.en),
  'zh-CN': () => import('./zh-CN').then((m) => m.zhCN),
});
