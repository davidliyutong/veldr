// @state hub-config | Window and Hub | startup or reconnect | reload runtime flags | supersede pending bootstrap reads | Hub runtime configuration
// Coordinates initial page bootstrap requests so settings, keybindings, hub
// config and the bundled terminal font load in parallel from module startup
// instead of waiting sequentially on first mount or font decoding.
import { latestLoad } from '../lib/listReader';
import { applySession } from '../platform/access';
import { currentAppearance } from '../core/appearance';
import { storage } from '@workspace/client-core/brand';
import { loadLocale } from '../i18n';
import { loadKeybindings } from '../commands/keybindings';
import { getPrefs } from '../core/prefs';
import { loadOwner } from '../core/settings';
import { useStore } from '../state/store';
import { loadTermFont, type TermFontWeight } from '@workspace/terminal/fonts';

const FONT_WEIGHT_KEY = 'termFontWeight';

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
  readonly ui: Promise<boolean>;
  readonly backend: Promise<boolean>;
  readonly keybindings: Promise<boolean>;
  readonly config: Promise<boolean>;
}

let loads: BootstrapLoads | undefined;

/** Starts initial hub fetches and terminal font preload in parallel (once per
 * page). Subsequent calls return the same promises so mounting App does not
 * duplicate requests already initiated by main.tsx. */
export function startBootstrap(opts: { preloadFont?: boolean } = {}): BootstrapLoads {
  if (loads) return loads;
  const guessedWeight = cachedFontWeight();
  if (opts.preloadFont) void loadTermFont(guessedWeight);
  // Preload the browser-detected locale in parallel with the settings requests so only
  // the active language bundle is fetched on startup.
  const initialLocale = loadLocale('auto');
  const backend = loadOwner.backend();
  const ui = loadOwner.ui().then(async (ok) => {
    if (ok) {
      await loadLocale(getPrefs().locale);
      const actualWeight = currentAppearance().fontWeight;
      rememberFontWeight(actualWeight);
      if (opts.preloadFont && actualWeight !== guessedWeight) void loadTermFont(actualWeight);
    } else {
      await initialLocale;
    }
    return ok;
  });
  const keybindings = loadKeybindings();
  const config = loadConfig();
  const settings = Promise.all([ui, backend]).then((results) => results.every(Boolean));
  loads = { ui, backend, settings, keybindings, config };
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
          await loadLocale(getPrefs().locale);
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
}
