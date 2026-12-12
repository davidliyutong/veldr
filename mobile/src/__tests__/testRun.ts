// Which test runs now. A test that timed out is not stopped: its body goes on
// in the background, and its waits would act on the next test's page. A wait
// takes the run it started in and ends, throwing, once that run is over
// (the test's cleanup began, or the next test started).
let run = 0;
let activeWaits = 0;

/** Ends the run now: the waits it started end at their next step. */
export function endRun(): void {
  run++;
}

/** The run now, for a wait to hold. */
export function currentRun(): number {
  return run;
}

/** Throws when the run of is over. */
export function stillRunning(of: number): void {
  if (of !== run) throw new Error('the test that waited has ended');
}

/** Marks an active wait loop so teardown only yields when a timed-out test is still waiting. */
export function trackWait(): () => void {
  activeWaits++;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    activeWaits--;
  };
}

/** Whether any wait from a timed-out test is still suspended. */
export function hasActiveWaits(): boolean {
  return activeWaits > 0;
}
