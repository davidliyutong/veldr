// Loaded before the test files of every backend test run (bunfig.toml):
//  1. Removes the temporary directories the tests made (tempdir.ts) after the
//     last test file ran.
//  2. Fails tests that emit unexpected console output or process warnings
//     (console-guard.ts).
import { afterAll, afterEach } from 'bun:test';
import { assertNoUnexpectedConsole, installConsoleGuard } from './console-guard.ts';
import { removeTempDirs } from './tempdir.ts';

installConsoleGuard();
afterEach(assertNoUnexpectedConsole);
afterAll(() => {
  try {
    assertNoUnexpectedConsole();
  } finally {
    removeTempDirs();
  }
});
