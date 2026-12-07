// The app's language: the phone's own messages (../i18n) and the web UI's,
// which its kit and the chats' view speak (web/src/i18n, a chunk per
// language). Both are loaded before the app is shown in it. The choice is
// also kept in IndexedDB (storage/idb.ts `prefs`), where the Service Worker,
// which cannot read the page's localStorage, finds the language to word
// lock-screen notifications in (push/swHandler.ts).
import { loadLocale } from '../../../web/src/i18n/index.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import { MobileNamespaceStore } from '../storage/idb.ts';
import { setAppearance, type LanguageChoice } from './appearance.ts';

/** Where the choice is kept for the Service Worker. */
export interface LanguagePrefs {
  saveLanguage(choice: string): Promise<void>;
}

let defaultPrefs: LanguagePrefs | undefined;

/** Keeps choice for the Service Worker; a store that cannot is let be (the
 * notifications are then worded in the browser's language). */
function keepForServiceWorker(choice: LanguageChoice, prefs?: LanguagePrefs): void {
  try {
    void (prefs ?? (defaultPrefs ??= new MobileNamespaceStore())).saveLanguage(choice).catch(() => {});
  } catch {
    // no IndexedDB in this browser: nothing to keep it in
  }
}

/** Shows the app in choice ('auto': the browser's), once the web UI's
 * messages of it are there, and keeps it for the Service Worker. */
export async function applyLanguage(choice: LanguageChoice, prefs?: LanguagePrefs): Promise<void> {
  keepForServiceWorker(choice, prefs);
  await loadLocale(choice).catch(() => undefined);
  useMobileStore.getState().setLocaleChoice(choice);
}

/** The user chose a language: kept on this phone and shown at once. */
export function chooseLanguage(choice: LanguageChoice, prefs?: LanguagePrefs): Promise<void> {
  setAppearance({ language: choice });
  return applyLanguage(choice, prefs);
}
