import { localeRuntime, detectLocale, type Locale } from './selection';
import type { KitKey, KitMessages } from './kit.en';
export { detectLocale, type Locale };
export type { KitKey, KitMessages };

export let locale: Locale = detectLocale(null);
const runtime = localeRuntime<KitKey>(
  { en: () => import('./kit.en').then((m) => m.kitEn), 'zh-CN': () => import('./kit.zh-CN').then((m) => m.kitZhCN) },
  () => locale,
  (next) => {
    locale = next;
  },
);
export const { loadLocale, setLocale, onLocaleChange, t, translate, isLocaleReady } = runtime;
export const { loaded: loadedKitLocales, reset: resetKitRendererI18nForTests } = runtime;
