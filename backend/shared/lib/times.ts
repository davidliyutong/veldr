// Times and durations as the hub, the nodes and their files write and read
// them.

/** d in UTC as RFC 3339, the fraction of a second only when there is one
 * and without its trailing zeros ("2026-11-02T09:30:00.12Z"): the form of
 * the times the chat journals and the vault's file already hold, and of
 * the transcripts' events (spec/vectors/transcript). */
export function formatRFC3339(d: Date): string {
  const iso = d.toISOString(); // 2026-11-02T09:30:00.120Z
  const ms = d.getUTCMilliseconds();
  if (ms === 0) return iso.slice(0, 19) + 'Z';
  return iso.slice(0, 19) + '.' + String(ms).padStart(3, '0').replace(/0+$/, '') + 'Z';
}

/** An RFC 3339 time (any offset, up to nanoseconds); null when s is not
 * one. */
export function parseRFC3339(s: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.test(s)) return null;
  // Date parses at most milliseconds.
  const t = Date.parse(s.replace(/(\.\d{3})\d+/, '$1'));
  return Number.isNaN(t) ? null : new Date(t);
}

const UNITS: Record<string, number> = { ns: 1e-6, us: 1e-3, µs: 1e-3, μs: 1e-3, ms: 1, s: 1000, m: 60_000, h: 3_600_000 };

/** Milliseconds of a duration as the command line's flags and the
 * settings take one: numbers with units, summed ("20m", "1h30m", "90s",
 * "1.5h", "300ms"), or "0"; throws on anything else. */
export function parseDuration(s: string): number {
  const fail = () => new Error(`invalid duration ${JSON.stringify(s)}`);
  const sign = s.startsWith('-') ? -1 : 1;
  let rest = s.replace(/^[-+]/, '');
  if (rest === '0') return 0;
  if (rest === '') throw fail();
  let ms = 0;
  while (rest) {
    const p = /^(\d*(?:\.\d*)?)([a-zµμ]+)/.exec(rest);
    if (!p || p[1] === '' || p[1] === '.' || !(p[2] in UNITS)) throw fail();
    ms += Number(p[1]) * UNITS[p[2]];
    rest = rest.slice(p[0].length);
  }
  return sign * ms;
}
