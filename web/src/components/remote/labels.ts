// How Settings › Remote Access says levels, device classes, keys and times.
import type { DeviceClass, Level } from '../../access';
import { t, type MessageKey } from '../../i18n';

export function levelLabel(level: Level | null | undefined): string {
  return level ? t(`access.level.${level}` as MessageKey) : t('access.level.none');
}

export const deviceClassLabel = (c: DeviceClass): string => t(`access.deviceClass.${c}` as MessageKey);

/** A long key, shortened to its ends. */
export function shortKey(pk: string): string {
  return pk.length > 18 ? `${pk.slice(0, 10)}…${pk.slice(-6)}` : pk;
}

/** A moment, in the user's locale; a dash for none. */
export function formatTime(ms: number | undefined): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return '—';
  return new Date(ms).toLocaleString();
}

/** What is left of hours: `2h 5m`, `5m`, or expired. */
export function formatExpiry(expiresAt: number, now = Date.now()): string {
  const rem = expiresAt - now;
  if (rem <= 0) return t('access.pairing.expired');
  const hours = Math.floor(rem / 3_600_000);
  const mins = Math.max(1, Math.floor((rem % 3_600_000) / 60_000));
  return hours > 0 ? t('access.pairing.expiresHours', { hours, mins }) : t('access.pairing.expiresMins', { mins });
}

/** What is left of minutes, as a clock: `4:05` (0:00 once over). */
export function formatCountdown(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
