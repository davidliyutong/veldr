// What the kit's components need above them, mounted at the root of every
// React tree: the main window, a detached tab, a standalone page, a root of
// its own (Picker's lists) and the Mobile PWA. It gives React Aria the UI's
// language, so its few built-in strings, the direction overlays are placed
// in and its locale-aware behavior follow the language our own messages are
// in (i18n), instead of the browser's.
import { useSyncExternalStore, type ReactNode } from 'react';
import { I18nProvider } from 'react-aria';
import { locale as uiLocale, onLocaleChange } from '../i18n/kit';

const current = () => uiLocale;

/** locale: the language the app shows when it keeps its own (the Mobile
 * PWA's); else the web UI's, followed as it changes. */
export function UiProvider({ locale, children }: { locale?: string; children: ReactNode }) {
  const followed = useSyncExternalStore(onLocaleChange, current, current);
  return <I18nProvider locale={locale ?? followed}>{children}</I18nProvider>;
}
