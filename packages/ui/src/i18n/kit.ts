import { localeRuntime, detectLocale, type Locale } from './selection';
import { kitEn, type KitKey, type KitMessages } from './kit.en';
import { kitZhCN } from './kit.zh-CN';
export { detectLocale, type Locale };
export type { KitKey, KitMessages };

export let locale: Locale = detectLocale(null);
const runtime = localeRuntime<KitKey>(
  { en: kitEn, 'zh-CN': kitZhCN },
  () => locale,
  (next) => {
    locale = next;
  },
);
export const { loadLocale, setLocale, onLocaleChange, t, translate, isLocaleReady } = runtime;
