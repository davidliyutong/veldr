// The browser's own choices for the portal: its language (a set that grows
// with each translation, so the kit's dropdown, each language named in
// itself and then in the language shown, first "Auto (system: …)") and its
// theme (System, Light, Dark: a set that does not grow, so the kit's
// segmented control where there is room, else the same three commands in a
// menu or a sheet).
import { useRef } from 'react';
import { Globe, LogOut, Monitor, Moon, Sun, UserCircle } from 'lucide-react';
import { useNavigate } from 'react-router';
import { useMenu } from '../../../../web/src/contextMenu.ts';
import { IconButton } from '../../../../web/src/ui/IconButton.tsx';
import { Segmented } from '../../../../web/src/ui/Segmented.tsx';
import { Dropdown } from '../../../../web/src/ui/Dropdown.tsx';
import type { SelectItem } from '../../../../web/src/ui/Select.tsx';
import { initials } from '../../../../web/src/ui/PresenceIndicator.tsx';
import { LOCALES, localeName, systemLocale, useI18n, type LanguageChoice } from '../i18n/index.tsx';
import { THEME_CHOICES, useAppearance, type ThemeChoice } from '../lib/appearance.tsx';
import { useActions, type Command, type CommandEntry } from '../lib/commands.tsx';
import { displayName } from '../lib/format.ts';
import { useSession, useUser } from '../lib/session.tsx';
import { FIRST_PLACE } from './nav.ts';

/** The language's options, as the desktop app's display language. */
export function useLanguageItems(): SelectItem<LanguageChoice>[] {
  const { t, locale } = useI18n();
  const own = (id: string) => LOCALES.find((l) => l.id === id)?.label ?? id;
  return [
    { value: 'auto', label: t('language.auto', { language: own(systemLocale()) }) },
    ...LOCALES.map((l) => {
      const here = localeName(l.id, locale);
      return { value: l.id, label: l.label, ...(here !== l.label ? { description: here } : {}), keywords: l.id };
    }),
  ];
}

/** The language, its button naming the language shown (the list says
 * whether it follows the system). */
export function LanguageSelect() {
  const { t, choice, locale, setLanguage } = useI18n();
  const items = useLanguageItems();
  const shown = LOCALES.find((l) => l.id === locale)!.label;
  return (
    <Dropdown<LanguageChoice>
      items={items}
      value={choice}
      onChange={(v) => void setLanguage(v)}
      keepOrder
      label={t('nav.language')}
      aria-label={t('nav.language')}
      display={{ label: shown, icon: <Globe aria-hidden /> }}
      className="portal-language"
    />
  );
}

const THEME_ICON = { system: Monitor, light: Sun, dark: Moon } as const;

/** The theme's three choices, the one chosen checked. */
export function useThemeCommands(): Command[] {
  const { t } = useI18n();
  const { choice, setChoice } = useAppearance();
  return THEME_CHOICES.map((c) => {
    const Icon = THEME_ICON[c];
    return { id: `theme-${c}`, label: t(`theme.${c}`), icon: <Icon aria-hidden />, checked: c === choice, run: () => setChoice(c) };
  });
}

/** The theme as a segmented control (where there is room for it). */
export function ThemeSegmented() {
  const { t } = useI18n();
  const { choice, setChoice } = useAppearance();
  return (
    <Segmented<ThemeChoice>
      aria-label={t('nav.theme')}
      value={choice}
      onChange={setChoice}
      options={THEME_CHOICES.map((c) => ({ value: c, label: t(`theme.${c}`) }))}
    />
  );
}

/** The theme as a button whose menu (or sheet) has the three choices. */
export function ThemeButton() {
  const { t } = useI18n();
  const { theme } = useAppearance();
  const open = useActions();
  const commands = useThemeCommands();
  const expanded = useMenuOpenAt();
  return (
    <IconButton
      ref={expanded.ref}
      icon={theme === 'light' ? <Sun aria-hidden /> : <Moon aria-hidden />}
      label={t('nav.theme')}
      hasPopup="menu"
      expanded={expanded.open}
      onPress={(e) => open(t('nav.theme'), commands, e.currentTarget)}
      data-theme-menu=""
    />
  );
}

/** Whether the kit's menu is open under the element at ref. */
function useMenuOpenAt() {
  const ref = useRef<HTMLButtonElement | null>(null);
  const open = useMenu((s) => !!s.menu && !!ref.current && s.menu.trigger === ref.current);
  return { ref, open };
}

/** Who is signed in, and their menu: the account, the theme, sign out. */
export function UserButton() {
  const { t } = useI18n();
  const user = useUser();
  const { logout } = useSession();
  const navigate = useNavigate();
  const open = useActions();
  const themes = useThemeCommands();
  const menu = useMenuOpenAt();
  const name = displayName(user);
  const role = t(`role.${user.role}`);
  const signOut = async () => {
    await logout();
    navigate('/login', { replace: true });
  };
  const commands: CommandEntry[] = [
    { id: 'account', label: t('nav.profile'), icon: <UserCircle aria-hidden />, run: () => navigate(FIRST_PLACE) },
    'sep',
    ...themes,
    'sep',
    { id: 'sign-out', label: t('nav.logout'), icon: <LogOut aria-hidden />, run: () => void signOut() },
  ];
  return (
    <button
      ref={menu.ref}
      type="button"
      className="portal-user"
      aria-haspopup="menu"
      aria-expanded={menu.open}
      aria-label={t('nav.accountMenu', { name })}
      onClick={(e) => open(name, commands, e.currentTarget)}
      data-user-menu=""
    >
      <span className="portal-avatar" aria-hidden>
        {initials(name)}
      </span>
      <span className="ellipsis">
        {name} · {role}
      </span>
    </button>
  );
}
