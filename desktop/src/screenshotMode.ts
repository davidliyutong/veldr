// Deterministic screenshot mode for documentation captures (PLAN.md §2.2):
//   - Triggered by `<ENV_PREFIX>SCREENSHOT_MODE=1` (or truthy) or `--screenshot-mode`.
//   - Disables window material (opaque background, no macOS vibrancy / Windows backdrop).
//   - Fixes the main window content area to exact 2000×1141 (`useContentSize: true`,
//     `setContentSize(2000, 1141)`, `enableLargerThanScreen: true`, non-resizable).
//   - Honors `--force-device-scale-factor` (defaults to `1` in screenshot mode so
//     captures are reproducible 2000×1141 PNGs even on HiDPI / Retina displays).
import type { BrowserWindowConstructorOptions } from 'electron';
import type { CommandLineLike } from './devMode';
import { ENV_PREFIX } from './hub';

export const SCREENSHOT_WIDTH = 2000;
export const SCREENSHOT_HEIGHT = 1141;
export const DEFAULT_SCREENSHOT_SCALE_FACTOR = 1;

export interface ScreenshotModeConfig {
  readonly enabled: boolean;
  readonly width: number;
  readonly height: number;
  readonly scaleFactor: number;
  readonly explicitScaleFactor: boolean;
  readonly disableMaterial: boolean;
}

export interface ScreenshotWindowLike {
  setContentSize(width: number, height: number): void;
  setMenuBarVisibility?(visible: boolean): void;
}

function isTruthyEnv(value: string | undefined): boolean {
  const trimmed = value?.trim() ?? '';
  return trimmed !== '' && trimmed !== '0' && trimmed.toLowerCase() !== 'false';
}

function hasArgFlag(argv: readonly string[], name: string): boolean {
  const lower = `--${name.toLowerCase()}`;
  const prefix = `${lower}=`;
  for (const arg of argv) {
    if (arg === '--') break;
    const argLower = arg.toLowerCase();
    if (argLower === lower) return true;
    if (argLower.startsWith(prefix)) {
      return isTruthyEnv(arg.slice(prefix.length));
    }
  }
  return false;
}

function readArgValue(argv: readonly string[], name: string): string | undefined {
  const lower = `--${name.toLowerCase()}`;
  const prefix = `${lower}=`;
  let value: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') break;
    const argLower = arg.toLowerCase();
    if (argLower === lower) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        value = next;
        i++;
      } else {
        value = '';
      }
    } else if (argLower.startsWith(prefix)) {
      value = arg.slice(prefix.length);
    }
  }
  return value;
}

function parseScaleFactor(raw: string | undefined): number | undefined {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return undefined;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n <= 0 || n > 8) return undefined;
  return n;
}

/** Resolves screenshot mode configuration from environment, argv, and Electron commandLine. */
export function resolveScreenshotMode(opts: {
  env: NodeJS.ProcessEnv;
  argv: readonly string[];
  commandLine?: CommandLineLike;
  envPrefix?: string;
}): ScreenshotModeConfig {
  const prefix = opts.envPrefix ?? ENV_PREFIX;
  const enabled =
    isTruthyEnv(opts.env[`${prefix}SCREENSHOT_MODE`]) ||
    hasArgFlag(opts.argv, 'screenshot-mode') ||
    Boolean(opts.commandLine?.hasSwitch('screenshot-mode'));

  const rawArgScale = readArgValue(opts.argv, 'force-device-scale-factor');
  const rawSwitchScale =
    rawArgScale === undefined && opts.commandLine?.hasSwitch('force-device-scale-factor')
      ? opts.commandLine.getSwitchValue('force-device-scale-factor')
      : undefined;
  const parsedScale = parseScaleFactor(rawArgScale ?? rawSwitchScale);

  return {
    enabled,
    width: SCREENSHOT_WIDTH,
    height: SCREENSHOT_HEIGHT,
    scaleFactor: parsedScale ?? DEFAULT_SCREENSHOT_SCALE_FACTOR,
    explicitScaleFactor: parsedScale !== undefined,
    disableMaterial: enabled,
  };
}

/** Applies Chromium command-line switches for screenshot mode before app.whenReady().
 * Always honors an explicit `--force-device-scale-factor` value; defaults to `1`
 * when screenshot mode is enabled so HiDPI displays still capture exact 2000×1141 PNGs. */
export function applyScreenshotSwitches(mode: ScreenshotModeConfig, commandLine: CommandLineLike): void {
  if (!mode.enabled) return;
  commandLine.removeSwitch?.('force-device-scale-factor');
  commandLine.appendSwitch('force-device-scale-factor', String(mode.scaleFactor));
}

/** BrowserWindow constructor overrides for screenshot mode. */
export function screenshotWindowOptions(mode: ScreenshotModeConfig, platform: string): Partial<BrowserWindowConstructorOptions> {
  if (!mode.enabled) return {};
  return {
    width: mode.width,
    height: mode.height,
    useContentSize: true,
    resizable: false,
    enableLargerThanScreen: true,
    ...(platform !== 'darwin' ? { frame: false, autoHideMenuBar: true } : {}),
  };
}

/** Enforces exact content dimensions (and hides the native menu bar on Linux/Windows)
 * immediately after creating a main window in screenshot mode. */
export function applyScreenshotWindow(win: ScreenshotWindowLike, mode: ScreenshotModeConfig, platform: string): void {
  if (!mode.enabled) return;
  win.setContentSize(mode.width, mode.height);
  if (platform !== 'darwin') {
    win.setMenuBarVisibility?.(false);
  }
}
