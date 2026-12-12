// The terminal colors of the settings: for the dark and the light theme a
// scheme (terminal.colorScheme.<theme>, a set that grows: a dropdown) with
// a preview, and the user's own colors (terminal.colors.<theme>.*) as named
// swatches (the kit's ColorField) that replace the scheme's, on the row's
// own line below it. Choosing another scheme drops the user's own colors of
// that theme, after asking.

import { ChevronDown, ChevronRight, RotateCcw } from 'lucide-react';
import { hasMessage, t, type MessageKey } from '../../i18n';
import { usePersistentState } from '../../lib/persistentState';
import { colors } from '../../prefs';
import { resetSetting, setSetting, useSettings, type SettingDef } from '../../settings';
import { ansiNames, schemeColors } from '../../terminal/schemes';
import { confirmDialog } from '../../dialog';
import { ColorField, Dropdown, IconButton, type DisabledReason } from '../../ui';
import { SettingItem } from './SettingItem';

type Theme = 'dark' | 'light';
const overrides = ['foreground', 'background', 'cursor', 'selection', 'palette'] as const;

/** The keys of a theme's own colors. */
export const colorKeys = (theme: Theme) => overrides.map((n) => `terminal.colors.${theme}.${n}`);

export function schemeLabel(id: string): string {
  const k = `settings.terminal.colorScheme.dark.${id}`;
  return hasMessage(k) ? t(k) : id;
}

export function ThemeColors({
  theme,
  scheme,
  viewOnly,
  onError,
}: {
  theme: Theme;
  scheme: SettingDef;
  viewOnly: boolean;
  onError(e: string | undefined): void;
}) {
  const values = useSettings((s) => s.values);
  const current = String(values[scheme.key]?.value ?? 'default');
  const own = colorKeys(theme).filter((k) => values[k] && values[k].source !== 'default');
  // Folded: its count of own colors says whether there is anything to see.
  // Kept for the next visit, per theme.
  const [open, setOpen] = usePersistentState(`settings.colors.${theme}`, false);
  const c = colors(theme);
  const base = schemeColors(current, theme);
  const locked = !!values[scheme.key]?.locked;

  const choose = async (id: string) => {
    if (id === current) return;
    if (
      own.length > 0 &&
      !(await confirmDialog({
        title: t('settings.colors.replaceTitle'),
        message: t('settings.colors.replace', { scheme: schemeLabel(id) }),
        confirm: t('settings.colors.replaceConfirm'),
      }))
    )
      return;
    onError(await setSetting(scheme.key, id));
    for (const k of own) onError(await resetSetting(k));
  };
  const set = async (name: (typeof overrides)[number], v: string | string[]) =>
    onError(await setSetting(`terminal.colors.${theme}.${name}`, v));
  const reset = async (name: (typeof overrides)[number]) => onError(await resetSetting(`terminal.colors.${theme}.${name}`));
  const isOwn = (name: (typeof overrides)[number]) => own.includes(`terminal.colors.${theme}.${name}`);
  const changed = current !== 'default' || own.length > 0;
  const reason: DisabledReason | undefined = locked
    ? { text: t('settings.lockedByFlag', { flag: `--${scheme.flag ?? scheme.key}` }) }
    : viewOnly
      ? 'viewOnly'
      : undefined;
  const label = t(`settings.${scheme.key}` as MessageKey);

  return (
    <SettingItem
      className={changed ? 'modified' : undefined}
      data-key={scheme.key}
      title={label}
      badges={changed && <span className="setting-dot" role="img" aria-label={t('settings.modified')} data-modified="" />}
      description={t(`settings.${scheme.key}.desc` as MessageKey)}
      control={
        <Dropdown
          items={(scheme.enum ?? []).map((id) => {
            const s = schemeColors(id, theme);
            return { value: id, label: schemeLabel(id), icon: <SchemeMini bg={s.background} palette={s.palette} /> };
          })}
          value={current}
          disabledReason={reason}
          keepOrder
          label={label}
          aria-label={label}
          onChange={(id) => void choose(id)}
        />
      }
      wide={<SchemePreview fg={c.foreground} bg={c.background} palette={c.palette} />}
    >
      <button type="button" className="link disclosure" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? <ChevronDown /> : <ChevronRight />}
        {t('settings.colors.customize')}
        {own.length > 0 && <span className="muted small"> · {t('settings.colors.customized', { n: own.length })}</span>}
      </button>
      {open && (
        <div className="swatches">
          <div className="swatch-group">
            {(['foreground', 'background', 'cursor', 'selection'] as const).map((name) => (
              <Swatch
                key={name}
                label={t(`settings.colors.${name}` as MessageKey)}
                value={c[name]}
                own={isOwn(name)}
                disabledReason={reason}
                onChange={(v) => void set(name, v)}
                onReset={() => void reset(name)}
              />
            ))}
          </div>
          <div className="swatch-grid">
            {c.palette.map((color, i) => (
              <Swatch
                key={i}
                label={t(`settings.colors.${i < 8 ? '' : 'bright.'}${ansiNames[i % 8]}` as MessageKey)}
                value={color}
                own={isOwn('palette') && color !== base.palette[i]}
                disabledReason={reason}
                onChange={(v) =>
                  void set(
                    'palette',
                    c.palette.map((x, j) => (j === i ? v : x)),
                  )
                }
                onReset={() => {
                  const next = c.palette.map((x, j) => (j === i ? base.palette[i] : x));
                  void (next.every((x, j) => x === base.palette[j]) ? reset('palette') : set('palette', next));
                }}
              />
            ))}
          </div>
        </div>
      )}
    </SettingItem>
  );
}

/** A scheme's background with its text and the 16 colors. */
export function SchemePreview({ fg, bg, palette }: { fg: string; bg: string; palette: string[] }) {
  return (
    <span className="scheme-preview" style={{ background: bg, color: fg }} aria-hidden>
      <span className="scheme-text">Aa</span>
      {palette.map((c, i) => (
        <span key={i} className="scheme-chip" style={{ background: c }} />
      ))}
    </span>
  );
}

/** A scheme in its list: its background with four of its colors. */
function SchemeMini({ bg, palette }: { bg: string; palette: string[] }) {
  return (
    <span className="scheme-mini" style={{ background: bg }} aria-hidden>
      {[1, 2, 4, 5].map((i) => (
        <span key={i} style={{ background: palette[i] }} />
      ))}
    </span>
  );
}

/** A named color (the kit's ColorField, its swatch alone); one the user
 * set has a button that puts the scheme's back. */
function Swatch({
  label,
  value,
  own,
  disabledReason,
  onChange,
  onReset,
}: {
  label: string;
  value: string;
  own: boolean;
  disabledReason?: DisabledReason;
  onChange(v: string): void;
  onReset(): void;
}) {
  return (
    <div className={`swatch ${own ? 'own' : ''}`} data-swatch={label}>
      <ColorField value={value} aria-label={label} showValue={false} disabledReason={disabledReason} onChange={onChange} />
      <span className="swatch-name ellipsis">{label}</span>
      {own && !disabledReason && (
        <span className="swatch-reset">
          <IconButton icon={RotateCcw} label={t('settings.colors.resetOne')} onPress={onReset} />
        </span>
      )}
    </div>
  );
}
