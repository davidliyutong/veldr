// A test's cleanup as steps that each run whatever the others do. Vitest runs
// a suite's afterEach hooks one after another and stops at the first that
// throws, so one step that fails (an unmount whose effects throw) would
// leave the fake clock, a stubbed global or a mocked property to the tests
// after it, which then fail for no fault of their own. The test's waits end
// first (testRun.ts): a test that timed out acts no more, and any suspended
// wait yields out before cleanup runs.
import { nextTurn } from './screens.ts';
import { endRun, hasActiveWaits } from './testRun.ts';

/** Runs every step in order, each also when one before it failed, then
 * throws the first failure (all of them when several failed). */
export async function teardown(...steps: ReadonlyArray<() => unknown>): Promise<void> {
  endRun();
  const errors: unknown[] = [];
  if (hasActiveWaits()) await nextTurn().catch((e: unknown) => errors.push(e));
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
