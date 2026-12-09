// The phone's appearance (app/appearance.ts): light or dark (or the
// system's), the color theme, the language and the terminals' text size,
// each applied at once and kept on this phone.
import { Check } from 'lucide-react';
import { ListRow } from '../../../../web/src/ui/ListRow.tsx';
import { Segmented } from '../../../../web/src/ui/Segmented.tsx';
import { colorThemes, DEFAULT_COLOR_THEME } from '../../../../web/src/themes.ts';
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
import { MenuFrame, MenuRow } from './MenuLayer.tsx';

export const themeChoiceName = (c: ThemeChoice): string => t(`appearance.theme.${c}`);

/** A color theme's name (spec/tokens.json themes). */
export const colorThemeName = (id: string): string => t(`appearance.colorTheme.${id}` as Parameters<typeof t>[0]);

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
          <span>{t('appearance.theme')}</span>
          <Segmented<ThemeChoice>
            aria-label={t('appearance.theme')}
            value={appearance.theme}
            onChange={(theme) => setAppearance({ theme })}
            options={(['system', 'light', 'dark'] as const).map((v) => ({ value: v, label: themeChoiceName(v) }))}
          />
        </div>
        <Rows>
          <MenuRow
            icon={<Swatch id={colorTheme} />}
            title={t('appearance.colorTheme')}
            meta={colorThemeName(colorTheme)}
            onOpen={() => navigate({ page: 'menu', menu: 'colorTheme' })}
            row="colorTheme"
          />
        </Rows>
      </Group>
      <Group title={t('appearance.language')}>
        <div className="m-setting">
          <span>{t('appearance.language')}</span>
          <Segmented<LanguageChoice>
            aria-label={t('appearance.language')}
            value={appearance.language}
            onChange={(language) => void chooseLanguage(language)}
            options={[
              { value: 'auto', label: t('appearance.language.auto') },
              { value: 'en', label: 'English' },
              { value: 'zh-CN', label: '中文' },
            ]}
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
    <MenuFrame title={t('appearance.colorTheme')}>
      <p className="m-note">{t('appearance.colorThemeHint')}</p>
      <Group title={t('appearance.colorTheme')}>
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
