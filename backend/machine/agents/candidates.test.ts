// How the sessions offered to choose from are ranked and named.
import { describe, expect, test } from 'bun:test';
import { CandidateLimits } from '#shared/proto/agentproto/index.ts';
import { rankCandidates, tilde, titleLine } from '../../../plugins/agents/machine/candidates.ts';
import type { Candidate } from './common.ts';
import { sid } from './testing.ts';

const c = (n: number, reason: Candidate['reason'], started: number | null, modified: number | null): Candidate => ({
  id: sid(n),
  reason,
  cwd: '/w',
  started,
  modified,
});

describe('ranking', () => {
  test('by reason; nearest the start among those made as it started; the newest write among the others', () => {
    const start = 1_000_000;
    const ranked = rankCandidates(
      [
        c(1, 'recent', start - 9000, start - 5000),
        c(2, 'active', start + 50_000, start + 90_000),
        c(3, 'start', start + 40_000, start + 99_000),
        c(4, 'start', start + 2000, start + 10_000),
        c(5, 'active', start + 60_000, start + 95_000),
        c(6, 'open', null, start),
        c(4, 'recent', start + 2000, start + 10_000),
      ],
      start,
    );
    expect(ranked.map((x) => [x.id, x.reason])).toEqual([
      [sid(6), 'open'],
      [sid(4), 'start'],
      [sid(3), 'start'],
      [sid(5), 'active'],
      [sid(2), 'active'],
      [sid(1), 'recent'],
    ]);
  });

  test('at most CandidateLimits.max', () => {
    const many = Array.from({ length: 30 }, (_, i) => c(i + 1, 'recent', null, i));
    const ranked = rankCandidates(many, null);
    expect(ranked.length).toBe(CandidateLimits.max);
    expect(ranked[0].id).toBe(sid(30));
  });
});

describe('naming', () => {
  test('one line, cut with an ellipsis', () => {
    expect(titleLine('  Fix the\n\n login   bug ')).toBe('Fix the login bug');
    const long = titleLine('x'.repeat(500));
    expect([...long].length).toBe(CandidateLimits.title);
    expect(long.endsWith('…')).toBe(true);
  });

  test('the home directory as ~', () => {
    expect(tilde('/home/dev/proj/', '/home/dev')).toBe('~/proj');
    expect(tilde('/home/dev', '/home/dev')).toBe('~');
    expect(tilde('/home/developer', '/home/dev')).toBe('/home/developer');
    expect(tilde('/srv/x', '')).toBe('/srv/x');
  });
});
