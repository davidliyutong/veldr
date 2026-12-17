import { locale, t, type Locale } from '../i18n/kit';

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['day', 86_400_000],
  ['hour', 3_600_000],
  ['minute', 60_000],
  ['second', 1000],
];

const CALENDAR_UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 365 * 86_400_000],
  ['month', 30 * 86_400_000],
  ['week', 7 * 86_400_000],
  ['day', 86_400_000],
  ['hour', 3_600_000],
  ['minute', 60_000],
];

const toMs = (ts: number) => (ts < 1_000_000_000_000 ? ts * 1000 : ts);

/** How long ago (or from now) a time (ms) is, in the UI's language:
 * "just now", "3 minutes ago", "in 2 hours". */
export function ago(at: number, now = Date.now()): string {
  const ms = at - now;
  if (Math.abs(ms) < 10_000) return t('ui.justNow');
  const [unit, size] = UNITS.find(([, s]) => Math.abs(ms) >= s) ?? UNITS[UNITS.length - 1];
  return new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(Math.round(ms / size), unit);
}

/** How long ago a time (ms) that can only have passed is (a session's last
 * change, when something was checked or started): one after now, which a
 * clock ahead of this one stamped (the hub's, a machine's) or which came
 * after now was last read, is "just now", never "in 3 minutes". */
export function since(at: number, now = Date.now()): string {
  return ago(Math.min(at, now), now);
}

/** How long a span (ms) is, to the second: "3 min 4 s". */
export function duration(ms: number): string {
  if (ms < 1000) return t('ui.duration.underSecond');
  const s = Math.round(ms / 1000);
  if (s < 60) return t('ui.duration.seconds', { n: s });
  const m = Math.floor(s / 60);
  if (m < 60) return t('ui.duration.minutes', { m, s: s % 60 });
  return t('ui.duration.hours', { h: Math.floor(m / 60), m: m % 60 });
}

/** When something happened (ms): its time today, else its day and time. */
export function when(ms: number): string {
  const d = new Date(ms);
  const today = d.toDateString() === new Date().toDateString();
  return today
    ? d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** Relative time for timestamps that may span months or years (seconds or ms).
 * Missing timestamps render as an em dash. */
export function formatRelative(ts: number | null | undefined, inLocale: Locale = locale, now = Date.now()): string {
  if (!ts) return '—';
  const ms = toMs(ts);
  const diff = ms - now;
  const abs = Math.abs(diff);
  try {
    const rtf = new Intl.RelativeTimeFormat(inLocale, { numeric: 'auto' });
    for (const [unit, size] of CALENDAR_UNITS) {
      if (abs >= size) return rtf.format(Math.round(diff / size), unit);
    }
    return rtf.format(Math.round(diff / 1000), 'second');
  } catch {
    return new Date(ms).toISOString();
  }
}
