import { expect, test } from 'bun:test';
import { Work } from '../work.ts';

test('a delayed request cannot acquire work after disable, and re-enabling starts a fresh lifetime', () => {
  let enabled = true;
  const work = new Work(() => enabled);
  const first = work.signal();
  expect(work.signal()).toBe(first);
  enabled = false;
  expect(() => work.signal()).toThrow(expect.objectContaining({ code: 'plugin_disabled' }));
  work.stop();
  expect(first.aborted).toBe(true);
  enabled = true;
  expect(work.signal().aborted).toBe(false);
});
