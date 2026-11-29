// The languages a translation can target: common ones by their names in
// the interface's language (Intl.DisplayNames), each also found by its own
// name and its code; any other is taken by its language tag.
import { locale } from '../../i18n';

/** The common target languages, by tag. */
export const COMMON_LANGUAGES = [
  'en',
  'zh-CN',
  'zh-TW',
  'ja',
  'ko',
  'fr',
  'de',
  'es',
  'pt-BR',
  'pt-PT',
  'it',
  'ru',
  'uk',
  'pl',
  'nl',
  'sv',
  'da',
  'nb',
  'fi',
  'cs',
  'sk',
  'hu',
  'ro',
  'bg',
  'el',
  'tr',
  'ar',
  'he',
  'fa',
  'hi',
  'bn',
  'ur',
  'th',
  'vi',
  'id',
  'ms',
  'fil',
  'sw',
  'ta',
  'te',
] as const;

/** A tag the hub takes (its settings check the same). */
export const LANGUAGE_TAG = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/;

/** Chinese by its script, which names it better than its region. */
const NAME_TAG: Record<string, string> = { 'zh-CN': 'zh-Hans', 'zh-TW': 'zh-Hant' };

function displayName(code: string, inLocale: string): string | undefined {
  try {
    const DN = (Intl as { DisplayNames?: typeof Intl.DisplayNames }).DisplayNames;
    if (!DN) return undefined;
    const name = new DN([inLocale], { type: 'language' }).of(NAME_TAG[code] ?? code);
    return name && name !== code ? name : undefined;
  } catch {
    return undefined;
  }
}

const capitalize = (s: string, loc: string) => {
  try {
    return s.charAt(0).toLocaleUpperCase(loc) + s.slice(1);
  } catch {
    return s.charAt(0).toUpperCase() + s.slice(1);
  }
};

/** The language's name in the interface's language, else its code. */
export function languageLabel(code: string, uiLocale: string = locale): string {
  const name = displayName(code, uiLocale);
  return name ? capitalize(name, uiLocale) : code;
}

/** The language's name in itself, else its code. */
export function nativeLanguageName(code: string): string {
  const name = displayName(code, NAME_TAG[code] ?? code);
  return name ? capitalize(name, code) : code;
}

export interface LanguageOption {
  code: string;
  label: string;
  native: string;
  /** More text a search finds it by (its code, its English name). */
  keywords: string;
}

/** The common languages by their names, sorted in the interface's
 * language. */
export function languageOptions(uiLocale: string = locale): LanguageOption[] {
  const opts = COMMON_LANGUAGES.map((code) => ({
    code,
    label: languageLabel(code, uiLocale),
    native: nativeLanguageName(code),
    keywords: [code, displayName(code, 'en')].filter(Boolean).join(' '),
  }));
  let collator: Intl.Collator | undefined;
  try {
    collator = new Intl.Collator(uiLocale);
  } catch {
    collator = undefined;
  }
  return opts.sort((a, b) => (collator ? collator.compare(a.label, b.label) : a.label.localeCompare(b.label)));
}

/** text as a tag the hub takes, its case made canonical (zh-cn → zh-CN);
 * undefined for anything else. */
export function canonicalLanguageTag(text: string): string | undefined {
  const s = text.trim();
  if (!LANGUAGE_TAG.test(s)) return undefined;
  try {
    const [c] = Intl.getCanonicalLocales(s);
    return c && LANGUAGE_TAG.test(c) ? c : s;
  } catch {
    return undefined;
  }
}
