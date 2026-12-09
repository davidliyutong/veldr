import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CommandLineLike } from './devMode';
import { materialsFor, windowMaterial } from './material';
import {
  applyScreenshotSwitches,
  applyScreenshotWindow,
  DEFAULT_SCREENSHOT_SCALE_FACTOR,
  resolveScreenshotMode,
  SCREENSHOT_HEIGHT,
  SCREENSHOT_WIDTH,
  screenshotWindowOptions,
} from './screenshotMode';

function fakeCommandLine(initial: Record<string, string> = {}): CommandLineLike & { switches: Map<string, string> } {
  const switches = new Map<string, string>(Object.entries(initial));
  return {
    switches,
    hasSwitch: (name) => switches.has(name),
    getSwitchValue: (name) => switches.get(name) ?? '',
    appendSwitch: (name, value = '') => {
      switches.set(name, value);
    },
    removeSwitch: (name) => {
      switches.delete(name);
    },
  };
}

test('screenshot mode is disabled by default', () => {
  const mode = resolveScreenshotMode({ env: {}, argv: ['electron', '.'], envPrefix: 'TEST_' });
  assert.equal(mode.enabled, false);
  assert.equal(mode.disableMaterial, false);
  assert.equal(mode.width, SCREENSHOT_WIDTH);
  assert.equal(mode.height, SCREENSHOT_HEIGHT);
  assert.equal(mode.scaleFactor, DEFAULT_SCREENSHOT_SCALE_FACTOR);
  assert.equal(mode.explicitScaleFactor, false);

  const cl = fakeCommandLine();
  applyScreenshotSwitches(mode, cl);
  assert.equal(cl.switches.has('force-device-scale-factor'), false);
  assert.deepEqual(screenshotWindowOptions(mode, 'darwin'), {});
  assert.deepEqual(screenshotWindowOptions(mode, 'linux'), {});
});

test('screenshot mode activates from env var or --screenshot-mode CLI flag', () => {
  const fromEnv = resolveScreenshotMode({ env: { TEST_SCREENSHOT_MODE: '1' }, argv: ['electron', '.'], envPrefix: 'TEST_' });
  assert.equal(fromEnv.enabled, true);
  assert.equal(fromEnv.disableMaterial, true);
  assert.equal(fromEnv.width, 2000);
  assert.equal(fromEnv.height, 1141);
  assert.equal(fromEnv.scaleFactor, 1);

  const disabledEnv = resolveScreenshotMode({ env: { TEST_SCREENSHOT_MODE: '0' }, argv: ['electron', '.'], envPrefix: 'TEST_' });
  assert.equal(disabledEnv.enabled, false);

  const falseEnv = resolveScreenshotMode({ env: { TEST_SCREENSHOT_MODE: 'false' }, argv: ['electron', '.'], envPrefix: 'TEST_' });
  assert.equal(falseEnv.enabled, false);

  const fromArgv = resolveScreenshotMode({ env: {}, argv: ['electron', '.', '--screenshot-mode'], envPrefix: 'TEST_' });
  assert.equal(fromArgv.enabled, true);

  const fromArgvFalse = resolveScreenshotMode({ env: {}, argv: ['electron', '.', '--screenshot-mode=0'], envPrefix: 'TEST_' });
  assert.equal(fromArgvFalse.enabled, false);

  const fromSwitch = resolveScreenshotMode({
    env: {},
    argv: ['electron', '.'],
    commandLine: fakeCommandLine({ 'screenshot-mode': '' }),
    envPrefix: 'TEST_',
  });
  assert.equal(fromSwitch.enabled, true);

  const afterTerminator = resolveScreenshotMode({ env: {}, argv: ['electron', '.', '--', '--screenshot-mode'], envPrefix: 'TEST_' });
  assert.equal(afterTerminator.enabled, false);
});

test('screenshot mode sets force-device-scale-factor=1 by default and honors explicit values', () => {
  const clDefault = fakeCommandLine();
  const modeDefault = resolveScreenshotMode({
    env: { TEST_SCREENSHOT_MODE: '1' },
    argv: ['electron', '.'],
    commandLine: clDefault,
    envPrefix: 'TEST_',
  });
  applyScreenshotSwitches(modeDefault, clDefault);
  assert.equal(clDefault.getSwitchValue('force-device-scale-factor'), '1');

  const clExplicit = fakeCommandLine();
  const modeExplicit = resolveScreenshotMode({
    env: { TEST_SCREENSHOT_MODE: '1' },
    argv: ['electron', '.', '--force-device-scale-factor=2'],
    commandLine: clExplicit,
    envPrefix: 'TEST_',
  });
  assert.equal(modeExplicit.scaleFactor, 2);
  assert.equal(modeExplicit.explicitScaleFactor, true);
  applyScreenshotSwitches(modeExplicit, clExplicit);
  assert.equal(clExplicit.getSwitchValue('force-device-scale-factor'), '2');

  const clSwitch = fakeCommandLine({ 'force-device-scale-factor': '1.5' });
  const modeSwitch = resolveScreenshotMode({
    env: {},
    argv: ['electron', '.', '--screenshot-mode'],
    commandLine: clSwitch,
    envPrefix: 'TEST_',
  });
  assert.equal(modeSwitch.scaleFactor, 1.5);
  assert.equal(modeSwitch.explicitScaleFactor, true);
  applyScreenshotSwitches(modeSwitch, clSwitch);
  assert.equal(clSwitch.getSwitchValue('force-device-scale-factor'), '1.5');

  // Invalid scale factor falls back to default 1.
  const modeBad = resolveScreenshotMode({
    env: { TEST_SCREENSHOT_MODE: '1' },
    argv: ['electron', '.', '--force-device-scale-factor=0'],
    envPrefix: 'TEST_',
  });
  assert.equal(modeBad.scaleFactor, 1);
  assert.equal(modeBad.explicitScaleFactor, false);
});

test('screenshot mode fixes content size to 2000x1141 and disables window materials', () => {
  const mode = resolveScreenshotMode({ env: { TEST_SCREENSHOT_MODE: '1' }, argv: ['electron', '.'], envPrefix: 'TEST_' });

  const macOpts = screenshotWindowOptions(mode, 'darwin');
  assert.deepEqual(macOpts, {
    width: 2000,
    height: 1141,
    useContentSize: true,
    resizable: false,
    enableLargerThanScreen: true,
  });

  const linuxOpts = screenshotWindowOptions(mode, 'linux');
  assert.deepEqual(linuxOpts, {
    width: 2000,
    height: 1141,
    useContentSize: true,
    resizable: false,
    enableLargerThanScreen: true,
    frame: false,
    autoHideMenuBar: true,
  });

  const calls: string[] = [];
  const win = {
    setContentSize(w: number, h: number) {
      calls.push(`size:${w}x${h}`);
    },
    setMenuBarVisibility(v: boolean) {
      calls.push(`menu:${v}`);
    },
  };
  applyScreenshotWindow(win, mode, 'darwin');
  assert.deepEqual(calls, ['size:2000x1141']);

  calls.length = 0;
  applyScreenshotWindow(win, mode, 'linux');
  assert.deepEqual(calls, ['size:2000x1141', 'menu:false']);

  // Window materials are disabled (opaque) when disabled=true on macOS and Windows 11.
  assert.deepEqual(materialsFor('darwin', '15.5.0', { disabled: mode.disableMaterial }), []);
  assert.equal(windowMaterial('darwin', '15.5.0', 'glass', { disabled: mode.disableMaterial }), undefined);
  assert.deepEqual(materialsFor('win32', '10.0.22621', { disabled: mode.disableMaterial }), []);
  assert.equal(windowMaterial('win32', '10.0.22621', 'glass', { disabled: mode.disableMaterial }), undefined);
});
