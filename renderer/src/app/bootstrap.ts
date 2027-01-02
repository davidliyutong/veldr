// @state hub-config | Window and Hub | startup or reconnect | reload runtime flags | supersede pending bootstrap reads | Hub runtime configuration
// Coordinates initial page bootstrap requests so settings, keybindings, hub
// config and the bundled terminal font load in parallel from module startup
// instead of waiting sequentially on first mount or font decoding.
import { latestLoad } from '../lib/listReader';
import { applySession } from '../platform/access';
import { currentAppearance } from '../core/appearance';
import { APP_SLUG, storage } from '@workspace/client-core/brand';
import { isLocale } from '@workspace/ui/locale';
import { detectLocale, loadLocale } from '../i18n';
import { loadKeybindings } from '../commands/keybindings';
import { getPrefs, usePrefs } from '../core/prefs';
import { loadOwner } from '../core/settings';
import { conn } from '../lib/conn';
import { useStore } from '../state/store';
import { terms } from '../state/terms';
import { loadTermFont, type TermFontWeight } from '@workspace/terminal/fonts';

const FONT_WEIGHT_KEY = 'termFontWeight';
const LOCALE_CACHE_KEY = 'locale';
const LOCALE_RELOAD_GUARD_KEY = `${APP_SLUG}.localeReloaded`;

function clearLocaleReloadGuard(): void {
  try {
    sessionStorage.removeItem(LOCALE_RELOAD_GUARD_KEY);
  } catch {
    // Storage refused.
  }
}

function claimLocaleReloadGuard(target: string): boolean {
  try {
    if (sessionStorage.getItem(LOCALE_RELOAD_GUARD_KEY) === target) return false;
    sessionStorage.setItem(LOCALE_RELOAD_GUARD_KEY, target);
    return true;
  } catch {
    // Without sessionStorage, refuse to reload so restricted storage never loops.
    return false;
  }
}

export function cachedFontWeight(): TermFontWeight {
  try {
    return storage.get(FONT_WEIGHT_KEY) === '500' ? 500 : 400;
  } catch {
    return 400;
  }
}

export function rememberFontWeight(weight: TermFontWeight): void {
  try {
    storage.set(FONT_WEIGHT_KEY, String(weight));
  } catch {
    // Storage refused (private mode).
  }
}

export function cachedLocale(): string | undefined {
  try {
    const value = storage.get(LOCALE_CACHE_KEY);
    return value && (value === 'auto' || isLocale(value)) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function rememberLocale(value: string): void {
  try {
    if (value === 'auto' || isLocale(value)) storage.set(LOCALE_CACHE_KEY, value);
  } catch {
    // Storage refused (private mode).
  }
}

/** Reads the hub's runtime flags (/api/config). Resolves to whether it succeeded. */
export const loadConfig = latestLoad(async (signal) => {
  try {
    const r = await fetch('/api/config', { signal });
    if (!r.ok) return false;
    const c = await r.json();
    if (signal.aborted) return false;
    if (c && typeof c === 'object') {
      applySession(c);
      useStore.setState({ sshLogin: c.ssh_login !== false });
    }
    return true;
  } catch {
    return false;
  }
});

export interface BootstrapLoads {
  readonly settings: Promise<boolean>;
  readonly mountReady: Promise<void>;
  readonly ui: Promise<boolean>;
  readonly backend: Promise<boolean>;
  readonly keybindings: Promise<boolean>;
  readonly config: Promise<boolean>;
}

let loads: BootstrapLoads | undefined;
let stopPrefsWatch: (() => void) | undefined;

/** Starts initial hub fetches and terminal font preload in parallel (once per
 * page). Subsequent calls return the same promises so mounting App does not
 * duplicate requests already initiated by main.tsx. */
export function startBootstrap(
  opts: { preloadFont?: boolean; connect?: boolean; reloadOnLocaleMismatch?: boolean | (() => void) } = {},
): BootstrapLoads {
  if (loads) return loads;
  stopPrefsWatch ??= usePrefs.subscribe((s, prev) => {
    if (s.prefs.locale !== prev.prefs.locale) rememberLocale(s.prefs.locale);
  });
  if (opts.connect) {
    conn.preconnect();
    terms.start();
  }
  const guessedWeight = cachedFontWeight();
  if (opts.preloadFont) void loadTermFont(guessedWeight);
  // Preload the cached (or browser-detected) locale in parallel with the settings
  // requests so only the active language bundle is fetched on startup.
  const savedLocale = cachedLocale();
  const initialLocale = loadLocale(savedLocale ?? 'auto');
  const backend = loadOwner.backend();
  const ui = loadOwner.ui().then(async (ok) => {
    const mountedLocale = await initialLocale;
    if (ok) {
      const actualLocale = getPrefs().locale;
      rememberLocale(actualLocale);
      const actualWeight = currentAppearance().fontWeight;
      rememberFontWeight(actualWeight);
      if (opts.preloadFont && actualWeight !== guessedWeight) void loadTermFont(actualWeight);
      const targetLocale = detectLocale(actualLocale);
      if (savedLocale !== undefined && opts.reloadOnLocaleMismatch) {
        if (targetLocale === mountedLocale) {
          clearLocaleReloadGuard();
        } else if (claimLocaleReloadGuard(targetLocale)) {
          // Match prefs.ts / SettingRow.tsx: static labels are captured at mount,
          // so a stale cached locale reloads once cleanly instead of remounting App.
          const doReload = typeof opts.reloadOnLocaleMismatch === 'function' ? opts.reloadOnLocaleMismatch : () => location.reload();
          doReload();
          return ok;
        }
      }
      await loadLocale(actualLocale);
    }
    return ok;
  });
  const keybindings = loadKeybindings();
  const config = loadConfig();
  const settings = Promise.all([ui, backend]).then((results) => results.every(Boolean));
  const mountReady = (savedLocale !== undefined ? initialLocale : ui).then(() => {});
  loads = { ui, backend, settings, mountReady, keybindings, config };
  return loads;
}

/** Retries only those initial bootstrap requests that failed transiently before
 * the event WebSocket connected, avoiding duplicate requests on normal startup. */
export async function retryFailedBootstrap(boot: BootstrapLoads, owner: 'ui' | 'backend', current = () => true): Promise<void> {
  const companion = owner === 'ui' ? boot.keybindings : boot.config;
  const [settingsOk, companionOk] = await Promise.all([boot[owner], companion]);
  if (!current()) return;
  const retries: Promise<unknown>[] = [];
  if (!settingsOk)
    retries.push(
      loadOwner[owner]().then(async (ok) => {
        if (ok && current() && owner === 'ui') {
          const actualLocale = getPrefs().locale;
          rememberLocale(actualLocale);
          await loadLocale(actualLocale);
          rememberFontWeight(currentAppearance().fontWeight);
        }
      }),
    );
  if (!companionOk) retries.push(owner === 'ui' ? loadKeybindings() : loadConfig());
  await Promise.all(retries);
}

/** Clears cached bootstrap state (tests only). */
export function resetBootstrapForTests(): void {
  loads = undefined;
  stopPrefsWatch?.();
  stopPrefsWatch = undefined;
}
