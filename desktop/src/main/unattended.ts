// A development instance run without a person at the screen (the
// end-to-end tests, smoke tests): <ENV_PREFIX>DESKTOP_DIALOGS=leave answers
// the shell's native questions (unsaved changes on leaving a page, the
// failure report) as "Leave", printed to stderr, instead of a modal dialog
// nobody can click, which would hold the main process until a test times
// out. A packaged or user's instance (not dev) always asks.
import { ENV_PREFIX } from '../hub';

/** Whether native questions are answered without asking, and how. */
export function unattended(dev: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  return dev && env[`${ENV_PREFIX}DESKTOP_DIALOGS`] === 'leave';
}

/** Says on stderr what an unattended run answered. */
export function answered(question: string): void {
  process.stderr.write(`dialogs: ${question}: leave\n`);
}
