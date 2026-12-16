// The desktop app's shell's messages (desktop/src): the one module of the
// UI's i18n the shell imports, with the dictionaries of its own messages
// (shell.en.ts, shell.zh-CN.ts) and nothing of the UI's.

import { shellEn } from './shell.en';
import { shellZhCN } from './shell.zh-CN';

export type Locale = 'en' | 'zh-CN';

/** A message the shell shows. */
export type ShellKey = keyof typeof shellEn;

const dicts: Record<Locale, Record<ShellKey, string>> = { en: shellEn, 'zh-CN': shellZhCN };

/** The locale of a saved language (null: none) or else of the system's
 * languages, in order of preference; English when none is known. */
export function detectLocale(saved: string | null, languages: readonly string[]): Locale {
  if (saved && Object.hasOwn(dicts, saved)) return saved as Locale;
  for (const l of languages) {
    const x = l.toLowerCase();
    if (x.startsWith('zh')) return 'zh-CN';
    if (x.startsWith('en')) return 'en';
  }
  return 'en';
}

/** A shell message in a locale, its {placeholders} filled from vars. */
export function translateShell(l: Locale, key: ShellKey, vars?: Record<string, string | number>): string {
  let s: string = dicts[l][key] ?? shellEn[key];
  if (vars) for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(String(v));
  return s;
}
