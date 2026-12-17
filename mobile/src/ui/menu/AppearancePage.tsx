// The phone's appearance (app/appearance.ts): light or dark (or the
// system's), the color theme, the language and the terminals' text size,
// each applied at once and kept on this phone.
import { Check } from 'lucide-react';
import { themeChoiceLabel, themeOptions } from '@workspace/ui/appearance';
import { ListRow } from '@workspace/ui/ListRow';
import { locales } from '@workspace/ui/locale';
import { Segmented } from '@workspace/ui/Segmented';
import { colorThemeLabel, colorThemes, DEFAULT_COLOR_THEME } from '@workspace/ui/themes';
import {
  resolveTheme,
  setAppearance,
  useAppearance,
  type LanguageChoice,
  type TerminalFontSize,
  type ThemeChoice,
} from '../../app/appearance.ts';
import { chooseLanguage } from '../../app/language.ts';
import { navigate } from '../../app/navigation.ts';
import { t } from '../../i18n/index.ts';
import { Group, Rows } from '../Page.tsx';
import { MenuFrame, MenuRow } from './MenuFrame.tsx';

export const themeChoiceName = themeChoiceLabel;
export const colorThemeName = colorThemeLabel;

/** A color theme's accent, as the theme in use draws it (its token's value). */
function Swatch({ id }: { readonly id: string }) {
  const kind = useAppearance((s) => resolveTheme(s.appearance.theme, s.systemDark));
  const theme = colorThemes.find((c) => c.id === id);
  return <span className="m-swatch" style={theme ? { background: theme.accent[kind] } : undefined} aria-hidden />;
}

export function AppearancePage() {
  const appearance = useAppearance((s) => s.appearance);
  const colorTheme = appearance.colorTheme ?? DEFAULT_COLOR_THEME;
  return (
    <MenuFrame title={t('menu.appearance')}>
      <Group title={t('appearance.display')}>
        <div className="m-setting">
          <span>{t('ui.theme')}</span>
          <Segmented<ThemeChoice>
            aria-label={t('ui.theme')}
            value={appearance.theme}
            onChange={(theme) => setAppearance({ theme })}
            options={themeOptions()}
          />
        </div>
        <Rows>
          <MenuRow
            icon={<Swatch id={colorTheme} />}
            title={t('ui.colorTheme')}
            meta={colorThemeName(colorTheme)}
            onOpen={() => navigate({ page: 'menu', menu: 'colorTheme' })}
            row="colorTheme"
          />
        </Rows>
      </Group>
      <Group title={t('ui.language')}>
        <div className="m-setting">
          <span>{t('ui.language')}</span>
          <Segmented<LanguageChoice>
            aria-label={t('ui.language')}
            value={appearance.language}
            onChange={(language) => void chooseLanguage(language)}
            options={[{ value: 'auto', label: t('ui.theme.system') }, ...locales.map((l) => ({ value: l.id, label: l.label }))]}
          />
        </div>
      </Group>
      <Group title={t('appearance.terminal')}>
        <div className="m-setting">
          <span>{t('appearance.terminalFont')}</span>
          <Segmented<TerminalFontSize>
            aria-label={t('appearance.terminalFont')}
            value={appearance.terminalFont}
            onChange={(terminalFont) => setAppearance({ terminalFont })}
            options={(['sm', 'md', 'lg'] as const).map((v) => ({ value: v, label: t(`appearance.terminalFont.${v}`) }))}
          />
        </div>
      </Group>
    </MenuFrame>
  );
}

/** The color themes: the accent of focus, selection, the one main button
 * of a screen and what waits for the user. */
export function ColorThemePage() {
  const chosen = useAppearance((s) => s.appearance.colorTheme) ?? DEFAULT_COLOR_THEME;
  return (
    <MenuFrame title={t('ui.colorTheme')}>
      <p className="m-note">{t('appearance.colorThemeHint')}</p>
      <Group title={t('ui.colorTheme')}>
        <Rows>
          {colorThemes.map((theme) => (
            <ListRow
              key={theme.id}
              icon={<Swatch id={theme.id} />}
              title={colorThemeName(theme.id)}
              badge={theme.id === chosen ? <Check className="m-chevron" aria-label={t('appearance.chosen')} /> : undefined}
              selected={theme.id === chosen}
              onOpen={() => setAppearance({ colorTheme: theme.id === DEFAULT_COLOR_THEME ? null : theme.id })}
              data-row={`theme:${theme.id}`}
            />
          ))}
        </Rows>
      </Group>
    </MenuFrame>
  );
}
