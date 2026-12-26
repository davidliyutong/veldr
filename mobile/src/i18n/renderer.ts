import { mobileMessages } from './runtime.ts';
export { detectLocale, locales, type Locale, type MessageKey, type MobileMessageKey, type Messages } from './runtime.ts';

export const {
  getLocale,
  loadLocale,
  setLocale,
  translate,
  t,
  loaded: loadedLocales,
  reset: resetMobileI18nForTests,
} = mobileMessages({
  en: () => import('./en.ts').then((m) => m.en),
  'zh-CN': () => import('./zh-CN.ts').then((m) => m.zhCN),
});
