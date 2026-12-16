// The color theme setting (appearance.colorTheme): a card per theme with
// its accent on the dark and the light background, chosen like a radio; a
// row of swatches that takes the setting row's width (SettingRow), as the
// themes grow. One that cannot change says why on each card.
import { colorThemes } from '@workspace/ui/themes';
import { hasMessage, t } from '../../i18n';
import { disabledTriggerProps, Tooltip, type DisabledReason } from '@workspace/ui';
import tokens from '../../../../spec/tokens.json';

export function themeLabel(id: string): string {
  const k = `settings.appearance.colorTheme.${id}`;
  return hasMessage(k) ? t(k) : id;
}

export function ThemePicker({
  value,
  disabledReason,
  onChange,
}: {
  value: string;
  disabledReason?: DisabledReason;
  onChange(id: string): void;
}) {
  const bg = tokens.color.background;
  const line = tokens.color.borderStrong;
  return (
    <div className="theme-picker" role="radiogroup" aria-label={t('settings.appearance.colorTheme')}>
      {colorThemes.map((th) => (
        <Tooltip key={th.id} disabledReason={disabledReason}>
          <button
            type="button"
            role="radio"
            aria-checked={th.id === value}
            className={`theme-card ${th.id === value ? 'on' : ''}`}
            data-theme-id={th.id}
            onClick={() => onChange(th.id)}
            {...disabledTriggerProps(disabledReason)}
          >
            <span className="theme-swatch" aria-hidden>
              {(['dark', 'light'] as const).map((kind) => (
                <span
                  key={kind}
                  className="theme-swatch-half"
                  style={{ background: bg[kind], borderColor: kind === 'light' ? line.light : 'transparent' }}
                >
                  <span className="theme-swatch-bar" style={{ background: th.accent[kind] }} />
                  <span className="theme-swatch-button" style={{ background: th.accent[kind], color: th.onAccent[kind] }}>
                    Aa
                  </span>
                </span>
              ))}
            </span>
            <span className="theme-name">{themeLabel(th.id)}</span>
          </button>
        </Tooltip>
      ))}
    </div>
  );
}
