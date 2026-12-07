import { locale, t } from '../i18n';

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['day', 86_400_000],
  ['hour', 3_600_000],
  ['minute', 60_000],
  ['second', 1000],
];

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
