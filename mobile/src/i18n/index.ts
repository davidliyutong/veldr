// Synchronous dictionaries for tests. Vite substitutes renderer.ts.
import { mobileMessages, type MessageKey, type MobileMessageKey, type Messages } from './runtime.ts';
import { en } from './en.ts';
import { zhCN } from './zh-CN.ts';

export { detectLocale, locales, type Locale } from './runtime.ts';
export type { MessageKey, MobileMessageKey, Messages };

export const { getLocale, loadLocale, setLocale, translate, t } = mobileMessages({ en, 'zh-CN': zhCN });
