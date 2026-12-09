import { expect, test } from 'bun:test';
import { formatRFC3339, parseDuration, parseRFC3339 } from './times.ts';

test('durations of the flags and settings', () => {
  for (const [s, ms] of [
    ['0', 0],
    ['300ms', 300],
    ['90s', 90_000],
    ['20m', 1_200_000],
    ['1h30m', 5_400_000],
    ['1.5h', 5_400_000],
  ] as const)
    expect(parseDuration(s)).toBe(ms);
  for (const bad of ['', '20', 'm', '1d', '1h 30m']) expect(() => parseDuration(bad)).toThrow('invalid duration');
});

test('RFC 3339 times keep the fraction of a second only when there is one', () => {
  expect(formatRFC3339(new Date(Date.UTC(2026, 10, 2, 9, 30, 0, 0)))).toBe('2026-11-02T09:30:00Z');
  expect(formatRFC3339(new Date(Date.UTC(2026, 10, 2, 9, 30, 0, 120)))).toBe('2026-11-02T09:30:00.12Z');
  expect(parseRFC3339('2026-11-02T10:30:00.123456789+01:00')?.toISOString()).toBe('2026-11-02T09:30:00.123Z');
  expect(parseRFC3339('2026-11-02 09:30:00')).toBeNull();
});
