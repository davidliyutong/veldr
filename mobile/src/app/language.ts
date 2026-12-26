// The app's language: the phone's own messages (../i18n) and the shared UI
// kit's small dictionary (packages/ui/src/i18n/kit, a chunk per language) are loaded
// before the app paints; the shared session catalog (packages/session-i18n,
// needed only by the lazy chat, terminal and preview views) loads on demand
// when one of those views opens, and stays in sync on language changes after.
// The choice is also kept in IndexedDB (storage/idb.ts `prefs`), where the
// Service Worker, which cannot read the page's localStorage, finds the
// language to word lock-screen notifications in (push/swHandler.ts).
import { installMessages } from '@workspace/session-i18n';
import { detectLocale, type Locale } from '@workspace/ui/kit';
import { loadLocale as loadMobileLocale } from '../i18n/index.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import { MobileNamespaceStore } from '../storage/idb.ts';
import { setAppearance, type LanguageChoice } from './appearance.ts';

/** Where the choice is kept for the Service Worker. */
export interface LanguagePrefs {
  saveLanguage(choice: string): Promise<void>;
}

let defaultPrefs: LanguagePrefs | undefined;
let webLocaleLoaded = false;
let switching: Promise<Locale> | undefined;
let selection = 0;

/** Loads the shared session messages for choice (used lazily by the
 * chat, terminal and preview chunks) so startup carries only the kit's words. */
export async function loadWebLocale(choice: string): Promise<void> {
  webLocaleLoaded = true;
  // Opening a lazy view must not start a second language selection.
  const language = switching ? await switching : detectLocale(choice, []);
  await prepareMessages(language);
}

async function prepareMessages(language: Locale) {
  const messages =
    language === 'zh-CN'
      ? (await import('@workspace/session-i18n/zh-CN')).sharedZhCN
      : (await import('@workspace/session-i18n/en')).sharedEn;
  installMessages(language, messages);
}

/** Keeps choice for the Service Worker; a store that cannot is let be (the
 * notifications are then worded in the browser's language). */
function keepForServiceWorker(choice: LanguageChoice, prefs?: LanguagePrefs): void {
  try {
    void (prefs ?? (defaultPrefs ??= new MobileNamespaceStore())).saveLanguage(choice).catch(() => {});
  } catch {
    // no IndexedDB in this browser: nothing to keep it in
  }
}

/** Shows the app in choice ('auto': the browser's), once the kit's messages
 * of it are there (and the web UI's too if a session view already loaded
 * them), and keeps it for the Service Worker. */
export async function applyLanguage(choice: LanguageChoice, prefs?: LanguagePrefs): Promise<void> {
  const token = ++selection;
  const pending = loadMobileLocale(choice, webLocaleLoaded ? prepareMessages : undefined);
  switching = pending;
  const next = await pending;
  if (token !== selection) return;
  switching = undefined;
  useMobileStore.getState().setLocaleChoice(next);
  keepForServiceWorker(choice, prefs);
}

/** The user chose a language: kept on this phone and shown at once. */
export function chooseLanguage(choice: LanguageChoice, prefs?: LanguagePrefs): Promise<void> {
  setAppearance({ language: choice });
  return applyLanguage(choice, prefs);
}
