// Font pickers for terminal and UI fonts (English/Latin and Chinese/CJK kept
// separate): the kit's Dropdown of the installed matching fonts, each drawn
// in itself, with the default first and any family typed offered as a row
// of its own (the dropdown's create row). The bundled family is the
// terminals' default and listed for the UI font too, as no computer's list
// has it. The computer's fonts are read when the list is first opened
// (a press or a key on it: the browser lets a page list them only on one).
// A preview line shows the combined English + CJK stack at the current font
// size. Fonts are a set that grows: a dropdown (the setting is `growing`).

import { useEffect, useMemo, useRef, useState } from 'react';
import { t, type MessageKey } from '../../i18n';
import { usePrefs } from '../../core/prefs';
import { addBundledFaces, BUNDLED_FAMILY as BUNDLED, quoteFontFamily, termFontFamily, uiCssFontFamily } from '@workspace/terminal/fonts';
import { cjkFonts, monospaceFonts, uiFonts, type FontList } from '../../terminal/localFonts';
import { Dropdown, type DisabledReason, type DropdownItem } from '@workspace/ui';

export type FontPickerKind = 'terminal' | 'terminal-cjk' | 'ui' | 'ui-cjk';

const LOADERS: Record<FontPickerKind, () => Promise<FontList>> = {
  terminal: monospaceFonts,
  'terminal-cjk': cjkFonts,
  ui: uiFonts,
  'ui-cjk': cjkFonts,
};

const LABELS: Record<FontPickerKind, MessageKey> = {
  terminal: 'settings.terminal.fontFamily',
  'terminal-cjk': 'settings.terminal.cjkFontFamily',
  ui: 'settings.appearance.uiFontFamily',
  'ui-cjk': 'settings.appearance.uiCjkFontFamily',
};

/** Bundled families listed as choices of their own after the default (the
 * terminal's default row is the bundled family already; it has no CJK). */
const BUNDLED_ROWS: Record<FontPickerKind, readonly string[]> = {
  terminal: [],
  'terminal-cjk': [],
  ui: [BUNDLED],
  'ui-cjk': [],
};

const PARTIAL_NOTES: Record<FontPickerKind, MessageKey> = {
  terminal: 'settings.font.partial',
  'terminal-cjk': 'settings.font.partialCjk',
  ui: 'settings.font.partialUi',
  'ui-cjk': 'settings.font.partialCjk',
};

export function FontPicker({
  value,
  disabledReason,
  kind = 'terminal',
  onChange,
}: {
  value: string;
  disabledReason?: DisabledReason;
  kind?: FontPickerKind;
  onChange(v: string): void;
}) {
  const [list, setList] = useState<FontList>();
  const asked = useRef(false);
  const live = useRef(true);
  useEffect(
    () => () => {
      live.current = false;
    },
    [],
  );
  // The computer's fonts, read once the list is first asked for.
  const load = () => {
    if (asked.current || disabledReason !== undefined) return;
    asked.current = true;
    void LOADERS[kind]().then((l) => live.current && setList(l));
    // Bundled rows are drawn in their own faces.
    if (BUNDLED_ROWS[kind].length) addBundledFaces();
  };
  const prefs = usePrefs((s) => s.prefs);
  const isTerm = kind === 'terminal' || kind === 'terminal-cjk';
  const size = isTerm ? prefs.termFontSize : prefs.uiFontSize;
  const defaultLabel = kind === 'terminal' ? t('settings.font.bundled', { font: BUNDLED }) : t('settings.font.systemDefault');

  /** Font stack for the combined preview (English/Latin + CJK together). */
  const previewStack = (v: string): string | undefined => {
    switch (kind) {
      case 'terminal':
        return termFontFamily(400, v, prefs.termCjkFontFamily);
      case 'terminal-cjk':
        return termFontFamily(400, prefs.termFontFamily, v);
      case 'ui':
        return uiCssFontFamily(v, prefs.uiCjkFontFamily) || undefined;
      case 'ui-cjk':
        return uiCssFontFamily(prefs.uiFontFamily, v) || undefined;
    }
  };

  /** Font stack for rendering an individual option row in its own typeface. */
  const rowStack = (v: string): string | undefined => {
    if (!v) return previewStack('');
    if (kind === 'terminal') return termFontFamily(400, v);
    if (kind === 'terminal-cjk') return `${quoteFontFamily(v)}, ${termFontFamily(400, prefs.termFontFamily)}`;
    if (kind === 'ui') return uiCssFontFamily(v) || undefined;
    return `${quoteFontFamily(v)}, ${uiCssFontFamily(prefs.uiFontFamily) || 'sans-serif'}`;
  };

  // Rows: the default option, the bundled families, the installed ones and
  // the current family when it is none of them.
  const items = useMemo((): DropdownItem[] => {
    const bundled = BUNDLED_ROWS[kind];
    // An installed copy of a bundled family is the same choice.
    const skip = new Set([...(kind === 'terminal' ? [BUNDLED] : []), ...bundled].map((f) => f.toLowerCase()));
    const out: DropdownItem[] = [
      { value: '', label: defaultLabel, font: rowStack(''), keywords: kind === 'terminal' ? BUNDLED : undefined },
    ];
    for (const f of bundled) out.push({ value: f, label: t('settings.font.bundled', { font: f }), font: rowStack(f), keywords: f });
    for (const f of list?.families ?? []) if (!skip.has(f.toLowerCase())) out.push({ value: f, label: f, font: rowStack(f) });
    // The current family stays reachable when it is not listed.
    if (value && !out.some((r) => r.value === value)) out.splice(1, 0, { value, label: value, font: rowStack(value) });
    return out;
  }, [list, value, kind, defaultLabel, prefs.termFontFamily, prefs.termCjkFontFamily, prefs.uiFontFamily, prefs.uiCjkFontFamily]);

  const previewFont = previewStack(value);
  const label = t(LABELS[kind]);
  return (
    <div className="font-picker">
      <span className="font-picker-trigger" onPointerDownCapture={load} onKeyDownCapture={load}>
        <Dropdown
          className="font-picker-button"
          items={items}
          value={value}
          keepOrder
          disabledReason={disabledReason}
          label={label}
          aria-label={label}
          placeholder={t('settings.font.search')}
          emptyText={list ? undefined : t('settings.font.loading')}
          create={(q) => {
            const typed = q.trim();
            return typed && !items.some((r) => r.value.toLowerCase() === typed.toLowerCase())
              ? t('settings.font.use', { font: typed })
              : undefined;
          }}
          onCreate={(q) => {
            const typed = q.trim();
            if (typed && typed !== value) onChange(typed);
          }}
          onChange={(v) => v !== value && onChange(v)}
        />
      </span>
      {list && !list.complete && <div className="muted small font-note">{t(PARTIAL_NOTES[kind])}</div>}
      <div className="font-preview" style={{ ...(previewFont ? { fontFamily: previewFont } : {}), fontSize: `${size}px` }} aria-hidden>
        {t(isTerm ? 'settings.font.preview' : 'settings.font.uiPreview')}
      </div>
    </div>
  );
}
