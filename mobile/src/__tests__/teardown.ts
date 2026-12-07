// A test's cleanup as steps that each run whatever the others do. Vitest runs
// a suite's afterEach hooks one after another and stops at the first that
// throws, so one step that fails (an unmount whose effects throw) would
// leave the fake clock, a stubbed global or a mocked property to the tests
// after it, which then fail for no fault of their own. The test's waits end
// first (testRun.ts): a test that timed out acts no more, and a wait of it on
// the fake clock (an act() around a timer) is let out before the real clock
// is back: an act() that never ends would hold React's for every test after.
import { vi } from 'vitest';
import { endRun } from './testRun.ts';

/** Longer than any step of the tests' waits on the fake clock. */
const WAIT_STEP_MS = 50;

/** Runs every step in order, each also when one before it failed, then
 * throws the first failure (all of them when several failed). */
export async function teardown(...steps: ReadonlyArray<() => unknown>): Promise<void> {
  endRun();
  const errors: unknown[] = [];
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(WAIT_STEP_MS).catch((e: unknown) => errors.push(e));
  for (const step of steps) {
    try {
      await step();
    } catch (e) {
      errors.push(e);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, `${errors.length} cleanup steps failed`);
}
