import { describe, expect, test } from 'bun:test';
import {
  assertNoUnexpectedConsole,
  captureStderr,
  drainConsoleViolations,
  expectConsole,
  silenceConsole,
  silenceWarnings,
} from './console-guard.ts';

describe('console-guard', () => {
  test('captures unexpected console calls and throws in assertNoUnexpectedConsole', () => {
    console.warn('rogue warning', 42);
    console.error('rogue error');
    expect(() => assertNoUnexpectedConsole()).toThrow(/Unexpected console\/warning output during test \(2\)/);
    // Drained after throwing, so afterEach stays clean.
    expect(drainConsoleViolations()).toEqual([]);
  });

  test('captures unexpected process.emitWarning calls', () => {
    process.emitWarning('deprecated thing', { code: 'TEST_DEP' });
    expect(() => assertNoUnexpectedConsole()).toThrow(/\[TEST_DEP\] deprecated thing/);
  });

  test('silenceConsole suppresses sync and async expected output', async () => {
    expect(
      silenceConsole(() => {
        console.log('ignored');
        return 7;
      }),
    ).toBe(7);
    expect(
      await silenceConsole(async () => {
        await Promise.resolve();
        console.warn('ignored async');
        return 'ok';
      }),
    ).toBe('ok');
    expect(drainConsoleViolations()).toEqual([]);
  });

  test('expectConsole captures calls and filters by method', async () => {
    const syncRes = expectConsole(() => {
      console.info('hello', { a: 1 });
      return 'sync';
    }, ['info']);
    expect(syncRes.result).toBe('sync');
    expect(syncRes.calls).toHaveLength(1);
    expect(syncRes.calls[0]!.method).toBe('info');
    expect(syncRes.calls[0]!.text).toContain('hello');

    const asyncRes = await expectConsole(async () => {
      await Promise.resolve();
      console.error('boom');
      return 99;
    }, ['error']);
    expect(asyncRes.result).toBe(99);
    expect(asyncRes.calls.map((c) => c.text)).toEqual(['boom']);
  });

  test('silenceWarnings suppresses matching codes only', () => {
    silenceWarnings('ALLOW_ME', () => {
      process.emitWarning('ok to ignore', { code: 'ALLOW_ME' });
      process.emitWarning('not ok', { code: 'DENY_ME' });
    });
    const v = drainConsoleViolations();
    expect(v).toEqual(['process.emitWarning: [DENY_ME] not ok']);
  });

  test('captureStderr captures process.stderr.write for sync and async calls', async () => {
    const s = captureStderr(() => {
      process.stderr.write('usage: test\n');
      return 2;
    });
    expect(s).toEqual({ result: 2, stderr: 'usage: test\n' });

    const a = await captureStderr(async () => {
      await Promise.resolve();
      process.stderr.write('err line\n');
      return 1;
    });
    expect(a).toEqual({ result: 1, stderr: 'err line\n' });
  });
});
