import { mainWindow } from './window';
// @state system-appearance | Browser window | Media query change | Read current preferences on attachment | Unsubscribe on disposal | Operating system display preferences
import { t } from './i18n/kit';
import { accentAttribute } from './themes';

export const THEME_CHOICES = ['system', 'light', 'dark'] as const;
export type ThemeChoice = (typeof THEME_CHOICES)[number];
export type ThemeKind = Exclude<ThemeChoice, 'system'>;

export function themeChoiceLabel(choice: ThemeChoice): string {
  return t(`ui.theme.${choice}`);
}

export function themeOptions(): { value: ThemeChoice; label: string }[] {
  return THEME_CHOICES.map((value) => ({ value, label: themeChoiceLabel(value) }));
}

export function applyThemeAttributes(kind: ThemeKind, colorTheme?: string, doc: Document = mainWindow()?.document) {
  const root = doc.documentElement;
  root.dataset.theme = kind;
  const accent = accentAttribute(colorTheme);
  if (accent) root.dataset.accent = accent;
  else delete root.dataset.accent;
}

const media = (q: string) => (typeof matchMedia === 'function' ? matchMedia(q) : undefined);

export function systemAppearance() {
  const dark = media('(prefers-color-scheme: dark)');
  const contrast = media('(prefers-contrast: more)');
  const motion = media('(prefers-reduced-motion: reduce)');
  const read = () => ({
    dark: dark?.matches ?? true,
    moreContrast: contrast?.matches ?? false,
    reducedMotion: motion?.matches ?? false,
  });
  function follow(update: (value: ReturnType<typeof read>) => void) {
    const refresh = () => update(read());
    const queries = [dark, contrast, motion];
    for (const query of queries) query?.addEventListener?.('change', refresh);
    refresh();
    return () => {
      for (const query of queries) query?.removeEventListener?.('change', refresh);
    };
  }
  return { read, follow };
}

export function resolveTheme(choice: ThemeChoice, systemDark = systemAppearance().read().dark): ThemeKind {
  return choice === 'system' ? (systemDark ? 'dark' : 'light') : choice;
}

export function applySystemAccess(moreContrast: boolean, reducedMotion: boolean, doc: Document = mainWindow()?.document) {
  const root = doc.documentElement;
  if (moreContrast) root.dataset.contrast = 'high';
  else delete root.dataset.contrast;
  if (reducedMotion) root.dataset.motion = 'reduced';
  else delete root.dataset.motion;
}
