import { afterEach, beforeEach } from 'bun:test';
import { plainConsole } from '../../scripts/__tests__/consoleGuard';
export type { ConsoleMethod } from '../../scripts/__tests__/consoleGuard';

const guard = plainConsole();
export const { withExpectedConsole, silenceConsole } = guard;

beforeEach(guard.begin);
afterEach(() => {
  guard.restore();
  guard.check();
});
