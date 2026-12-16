import { expect, it } from 'vitest';
import { ChatGaps } from '@workspace/conversation/chatRevisions';

const batch = (rev: number, full = false, title = 'item') => ({ rev, full, states: [{ id: 'a', title }] });

it('keeps the deletion watermark after overflow and releases the shared byte budget on recovery', () => {
  const gaps = new ChatGaps<{ id: string; title: string }>(2, JSON.stringify(batch(6)).length);
  expect(gaps.push('m', 1, batch(4, false, 'x'.repeat(256)))).toBe('refresh');
  expect(gaps.snapshot('m', 1, batch(3, true), false)).toBeUndefined();
  expect(gaps.snapshot('m', 1, batch(4, true), false)?.rev).toBe(4);
  expect(gaps.push('m', 4, batch(6))).toBe('refresh');
  expect(gaps.push('n', 4, batch(6))).toBe('refresh');
  expect(gaps.push('n', 4, batch(5))).toBe('refresh');
  expect(gaps.push('m', 4, batch(5))).toEqual(batch(6));
  expect(gaps.push('n', 4, batch(6))).toBe('refresh');
  expect(gaps.push('n', 4, batch(5))).toEqual(batch(6));
  expect(gaps.size).toBe(0);
});

it('drops a queue at its event limit without publishing the surviving tail by itself', () => {
  const gaps = new ChatGaps<{ id: string; title: string }>(2);
  for (const rev of [3, 4, 5]) expect(gaps.push('m', 1, batch(rev))).toBe('refresh');
  expect(gaps.push('m', 1, batch(2))).toBe('refresh');
  expect(gaps.snapshot('m', 1, batch(4, true), false)).toEqual(batch(5, true));
});
