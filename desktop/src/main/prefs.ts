// Window material, zoom, traffic-light geometry, i18n, lazy Keychain migration,
// and shell settings/keybindings synchronization for the desktop main process.
import { app, nativeTheme, safeStorage, type BrowserWindow, type BrowserWindowConstructorOptions } from 'electron';
import { join } from 'node:path';
import tokens from '../../../spec/tokens.json';
import { detectLocale, translateShell, type Locale, type ShellKey } from '@workspace/desktop-contract/shell';
import { runBounded } from '../enclave';
import type { ShellSettings } from '../follow';
import { DesktopError } from '../hub';
import { codeIdentity, instanceFiles, KEYCHAIN_RECORD, keychainMigration, runTool, safeStorageItem, securityKeychain } from '../keychain';
import { DEFAULT_MATERIAL, materialsFor, TRANSPARENT, windowMaterial } from '../material';
import type { Binding } from '../menu';
import type { Platform } from '../platform';
import { sameBindings } from '../startup';
import { macTrafficLightPosition } from '../titlebar';
import { UNLOCK_FILE, type Prepared } from '../unlockStore';
import { HELLO_TIMEOUT_MS, POWERSHELL_ARGS, powershellPath, type RunPowerShell } from '../windowsHello';
import { liveWindows, type MainState } from './state';

/** macOS: the step that gives safeStorage's keychain item to this build
 * when another build made it, before the vault's unlock store or device key
 * store first uses safeStorage (keychain.ts). A development run (Electron's own
 * executable, which rebuilding the app does not change) only records that it
 * made the item, so that a packaged build moves it; an explicit --user-data-dir
 * (isolated runs) leaves the item and the instances' files alone.
 *
 * CRITICAL: Returns a lazy thunk — never invokes Keychain or safeStorage here. */
export function keychainStep(platform: Platform): (() => Promise<Prepared>) | undefined {
  if (platform !== 'darwin' || app.commandLine.hasSwitch('user-data-dir')) return undefined;
  const appData = app.getPath('appData');
  return keychainMigration({
    move: app.isPackaged,
    safe: safeStorage,
    // The bundle of Contents/MacOS/<executable>, which a restored item trusts.
    keychain: securityKeychain(safeStorageItem(app.getName()), join(process.execPath, '..', '..', '..'), runTool),
    identity: () => codeIdentity(runTool, process.pid),
    own: join(app.getPath('userData'), UNLOCK_FILE),
    files: () => instanceFiles(appData),
    record: join(appData, KEYCHAIN_RECORD),
  });
}

export function localeFor(state: MainState): Locale {
  return detectLocale(state.language === 'auto' ? null : state.language, app.getPreferredSystemLanguages());
}

export function translateFor(state: MainState, key: ShellKey, vars?: Record<string, string>): string {
  return translateShell(localeFor(state), key, vars);
}

export function describeError(state: MainState, error: unknown): string {
  if (error instanceof DesktopError) return translateFor(state, error.key) + (error.detail ? ` (${error.detail})` : '');
  return String(error);
}

/** Runs PowerShell with the script on stdin (Windows Hello). */
export const runPowerShell: RunPowerShell = (script, env) =>
  runBounded(powershellPath(process.env.SystemRoot), POWERSHELL_ARGS, script, {
    env: { ...process.env, ...env },
    timeoutMs: HELLO_TIMEOUT_MS,
    maxOutput: 64 * 1024,
  });

/** What the hub says a nonce of the vault's proofs is for: asked of the
 * hub directly, as the desktop client. */
export async function proofPurpose(state: MainState, nonce: string): Promise<unknown> {
  if (!state.hub) return undefined;
  const res = await state.hub.fetch(`/api/p/vault/proof/${encodeURIComponent(nonce)}`, { signal: AbortSignal.timeout(5000) });
  return res.ok ? await res.json() : undefined;
}

/** What the shell draws behind a window's page for the material setting;
 * undefined when it is opaque, disabled in screenshot mode, or this system
 * has no such material. */
export function drawnMaterial(state: MainState) {
  return windowMaterial(state.platform, process.getSystemVersion(), state.material, {
    disabled: state.screenshotMode.disableMaterial,
  });
}

/** Solid opaque theme background (color.background in spec/tokens.json) for
 * embedded WebContentsViews (browser / Web Apps / VS Code), which otherwise
 * default to opaque white `#FFFFFF` and flash on tab switches in dark mode. */
export function viewBackground(): string {
  return tokens.color.background[nativeTheme.shouldUseDarkColors ? 'dark' : 'light'];
}

/** The page's background (color.background in spec/tokens.json), shown
 * before it paints; transparent over a material. */
export function windowBackground(state: MainState): string {
  if (drawnMaterial(state)) return TRANSPARENT;
  return viewBackground();
}

/** Draws the material behind a window's page, or takes it away, and the
 * page's background with it. */
export function applyMaterial(state: MainState, win: BrowserWindow): void {
  if (win.isDestroyed()) return;
  const m = drawnMaterial(state);
  if (state.platform === 'darwin') win.setVibrancy(m?.vibrancy ?? null);
  else if (materialsFor(state.platform, process.getSystemVersion()).length > 0) win.setBackgroundMaterial(m?.backdrop ?? 'none');
  win.setBackgroundColor(windowBackground(state));
}

/** The options of a window for its material: on macOS the vibrancy stays
 * vivid while another app is in front, as a terminal's background does. */
export function materialOptions(state: MainState): Pick<BrowserWindowConstructorOptions, 'visualEffectState'> {
  if (state.screenshotMode.disableMaterial) return {};
  return state.platform === 'darwin' ? { visualEffectState: 'active' } : {};
}

/** Zooms the main window, detached tab windows, and isolated VS Code views to the zoom setting. */
export function applyZoom(state: MainState): void {
  for (const { win } of liveWindows(state)) {
    const contents = win.webContents;
    if (!contents.isDestroyed() && contents.getZoomFactor() !== state.zoomFactor) contents.setZoomFactor(state.zoomFactor);
  }
  state.vscodeHost?.applyZoom(state.zoomFactor);
}

/** Keeps the macOS traffic lights vertically centered in the integrated header
 * row as the UI font size or window zoom changes. */
export function applyWindowButtons(state: MainState): void {
  if (state.platform === 'darwin' && state.mainWindow && !state.mainWindow.isDestroyed()) {
    state.mainWindow.setWindowButtonPosition(macTrafficLightPosition(state.uiFontSize, state.zoomFactor));
  }
}

/** Applies hub-driven shell settings (theme, zoom, UI font size, material, language). */
export function applySettings(state: MainState, s: ShellSettings, rebuildMenu: () => void): void {
  nativeTheme.themeSource = s.theme;
  state.theme = s.theme;
  state.zoomFactor = s.zoom;
  state.uiFontSize = s.uiFontSize;
  state.presence?.setMobilePolicy(s.mobileWhenDesktop);
  applyZoom(state);
  applyWindowButtons(state);
  const nextMaterial = state.screenshotMode.disableMaterial ? DEFAULT_MATERIAL : s.material;
  if (nextMaterial !== state.material) {
    state.material = nextMaterial;
    if (state.platform === 'darwin') state.adapters.browserVibrancy.setEnabled(!!drawnMaterial(state)?.vibrancy);
    for (const { win } of liveWindows(state)) applyMaterial(state, win);
  }
  const languageChanged = s.language !== state.language;
  if (languageChanged) state.language = s.language;
  state.startupState?.updateSettings({
    theme: state.theme,
    material: state.material,
    zoom: state.zoomFactor,
    uiFontSize: state.uiFontSize,
    language: state.language,
  });
  if (languageChanged) rebuildMenu();
}

export function applyBindings(state: MainState, b: Binding[], rebuildMenu: () => void): void {
  if (sameBindings(state.bindings, b)) return;
  state.bindings = b;
  rebuildMenu();
}
