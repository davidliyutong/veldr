// The kit owns the active locale. The client supplies a catalog for that
// locale before rendering session views. Desktop can supply a superset
// for dynamic error codes from its plugins.
import { formatMessage } from '@workspace/ui/locale';
import { locale, type Locale } from '@workspace/ui/kit';
import type { SharedMessages } from './en';
export { locale };
export type MessageKey = keyof SharedMessages;

type Lookup = (key: string) => string | undefined;
const catalogs: Partial<Record<Locale, Lookup>> = {};
export function installMessages(language: Locale, messages: SharedMessages, extra?: Lookup) {
  catalogs[language] = (key) => extra?.(key) ?? (Object.hasOwn(messages, key) ? messages[key as MessageKey] : undefined);
}

function message(key: string) {
  return catalogs[locale]?.(key) ?? catalogs.en?.(key);
}

export function hasMessage(key: string): key is MessageKey {
  return message(key) !== undefined;
}

export function t(key: MessageKey, vars?: Record<string, string | number>): string {
  return formatMessage(message(key) ?? key, vars);
}

export function lookupFailure(code: string, ...namespaces: string[]): string | undefined {
  for (const ns of [...namespaces, 'error']) {
    const k = `${ns}.${code}`;
    if (hasMessage(k)) return t(k);
  }
  return undefined;
}

/** Localized description of how a terminal ended (exit code or close reason). */
export function terminalClosedText(closed: { readonly reason: string; readonly code?: number }): string {
  if (closed.code !== undefined) return t('term.exitedCode', { code: closed.code });
  const key = `term.closed.${closed.reason}`;
  return hasMessage(key) ? t(key) : t('term.closed.other', { reason: closed.reason });
}
