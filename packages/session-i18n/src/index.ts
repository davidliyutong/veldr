// The kit owns the active locale. The client supplies a catalog for that
// locale before rendering session views. Desktop can supply a superset
// for dynamic error codes from its plugins.
import { formatMessage } from '@workspace/ui/locale';
import { locale, type Locale } from '@workspace/ui/kit';
import type { SharedMessages } from './en';
export { locale };
export type MessageKey = keyof SharedMessages;

const catalogs: Partial<Record<Locale, SharedMessages>> = {};
export function installMessages(language: Locale, messages: SharedMessages) {
  catalogs[language] = messages;
}

export function hasMessage(key: string): key is MessageKey {
  const catalog = catalogs[locale] ?? catalogs.en;
  return !!catalog && Object.hasOwn(catalog, key);
}

export function t(key: MessageKey, vars?: Record<string, string | number>): string {
  return formatMessage(catalogs[locale]?.[key] ?? catalogs.en?.[key] ?? key, vars);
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
