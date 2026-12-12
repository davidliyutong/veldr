// The status bar's translation language (ai.translate.defaultLanguage),
// shown while translation has a model: the language translations go to,
// and a press that chooses another from a dropdown (the kit's: languages
// keep being added, docs/features/52-ui-components.md#choosing-a-control)
// with the same searchable list as Settings (its first row follows the
// interface's language); a language tag typed in its search field that no
// row has is offered as a row of its own, so any language can be chosen.
// Each result can still switch its own (ResultOverlay.tsx).
import { useRef, useState } from 'react';
import { Languages } from 'lucide-react';
import { locale, t } from '../../i18n';
import { setSetting, useSettings } from '../../settings';
import { useStore } from '../../state/store';
import { disabledTriggerProps, pick, Tooltip, type DisabledReason } from '../../ui';
import { defaultTargetLanguage } from './api';
import { languagePickerItems, languageTagRow } from './LanguagePicker';
import { canonicalLanguageTag, languageLabel } from './languages';

const KEY = 'ai.translate.defaultLanguage';

export function TranslateLanguageItem() {
  const setting = useSettings((s) => String(s.values[KEY]?.value ?? ''));
  const locked = useSettings((s) => Boolean(s.values[KEY]?.locked));
  const flag = useSettings((s) => s.defs.find((d) => d.key === KEY)?.flag);
  const configured = useSettings((s) => Boolean(s.values['purpose.ai.translate']?.value));
  const viewOnly = useSettings((s) => s.viewOnly);
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  if (!configured) return null;

  const name = languageLabel(defaultTargetLanguage(locale, setting));
  const title = t(setting ? 'ai.translate.statusTitle' : 'ai.translate.statusTitleFollow', { language: name });
  const reason: DisabledReason | undefined = locked
    ? { text: t('settings.lockedByFlag', { flag: `--${flag ?? KEY}` }) }
    : viewOnly
      ? 'viewOnly'
      : undefined;
  const choose = async () => {
    if (!button.current) return;
    const items = languagePickerItems(setting, true);
    setOpen(true);
    const chosen = await pick(button.current, {
      items,
      value: setting,
      placeholder: t('ai.lang.search'),
      emptyText: t('ai.lang.noMatch'),
      label: t('ai.translate.targetLanguage'),
      create: (query) => languageTagRow(items, query),
    });
    setOpen(false);
    const value = typeof chosen === 'object' ? canonicalLanguageTag(chosen.create) : chosen;
    if (value === undefined || value === setting) return;
    const err = await setSetting(KEY, value);
    if (err) useStore.getState().toast(err);
  };

  return (
    <Tooltip content={title} disabledReason={reason}>
      <button
        ref={button}
        type="button"
        className="status-command ai-translate-status"
        aria-label={title}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => void choose()}
        {...disabledTriggerProps(reason)}
      >
        <Languages aria-hidden />
        <span>{name}</span>
      </button>
    </Tooltip>
  );
}
