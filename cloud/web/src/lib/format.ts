import type { Locale } from '../i18n/index.tsx';

function toMs(ts: number): number {
  return ts < 1_000_000_000_000 ? ts * 1000 : ts;
}

const intlLocale = (locale: Locale) => (locale === 'zh-CN' ? 'zh-CN' : 'en-US');

export function formatDate(ts: number | null | undefined, locale: Locale): string {
  if (!ts) return '—';
  try {
    return new Intl.DateTimeFormat(intlLocale(locale), { dateStyle: 'medium', timeStyle: 'short' }).format(toMs(ts));
  } catch {
    return new Date(toMs(ts)).toISOString();
  }
}

export function formatRelative(ts: number | null | undefined, locale: Locale): string {
  if (!ts) return '—';
  const ms = toMs(ts);
  const diff = ms - Date.now();
  const abs = Math.abs(diff);
  try {
    const rtf = new Intl.RelativeTimeFormat(intlLocale(locale), { numeric: 'auto' });
    const steps: [Intl.RelativeTimeFormatUnit, number][] = [
      ['year', 365 * 86_400_000],
      ['month', 30 * 86_400_000],
      ['week', 7 * 86_400_000],
      ['day', 86_400_000],
      ['hour', 3_600_000],
      ['minute', 60_000],
    ];
    for (const [unit, size] of steps) {
      if (abs >= size) return rtf.format(Math.round(diff / size), unit);
    }
    return rtf.format(Math.round(diff / 1000), 'second');
  } catch {
    return formatDate(ts, locale);
  }
}

export function displayName(u: { username: string; display_name: string | null } | null | undefined): string {
  if (!u) return '—';
  return u.display_name || u.username;
}

export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '?';
  const first = (w: string) => Array.from(w)[0] ?? '';
  const pick = words.length > 1 ? first(words[0]!) + first(words[1]!) : first(words[0]!);
  return pick.toLocaleUpperCase();
}

export function shortenKey(key: string, head = 10, tail = 6): string {
  if (!key) return '—';
  if (key.length <= head + tail + 3) return key;
  return `${key.slice(0, head)}…${key.slice(-tail)}`;
}

export function digitsOnly(raw: string): string {
  return raw.replace(/\D/g, '');
}

export function generatePassword(length = 16): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%';
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

export function isExpired(ts: number): boolean {
  return toMs(ts) <= Date.now();
}
