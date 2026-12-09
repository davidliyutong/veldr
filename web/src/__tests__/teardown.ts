// A test's cleanup as steps that each run whatever the others do. Vitest runs
// a suite's afterEach hooks one after another and stops at the first that
// throws, so one step that fails (an unmount whose effects throw) would leave
// the fake clock or a stubbed global to the tests after it, which then fail
// for no fault of their own.

/** Runs every step in order, each also when one before it failed, then
 * throws the first failure (all of them when several failed). */
export async function teardown(...steps: ReadonlyArray<() => unknown>): Promise<void> {
  const errors: unknown[] = [];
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
