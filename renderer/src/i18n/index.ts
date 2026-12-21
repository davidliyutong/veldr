// Synchronous dictionaries for tests and Node. Vite substitutes renderer.ts.
import { desktopMessages, type Locale, type MessageKey } from './runtime';
import { en } from './en';
import { zhCN } from './zh-CN';
export { detectLocale, systemLocale, locales, localeName, locale, onLocaleChange } from './runtime';
export type { Locale, MessageKey };
export const { loadLocale, setLocale, t, translate, hasMessage } = desktopMessages({ en, 'zh-CN': zhCN });
setLocale('auto');

/** The prefixes of a message key: `a` and `a.b` of `a.b.c`. */
type Prefixes<K extends string> = K extends `${infer Head}.${infer Rest}` ? Head | `${Head}.${Prefixes<Rest>}` : never;

/** A namespace of messages, under which keys are made at runtime (a
 * failure code's text: `files.error` of `files.error.<code>`, lib/api.ts
 * codeText); one that no key is under fails the build. */
export type MessageNamespace = Prefixes<MessageKey>;
