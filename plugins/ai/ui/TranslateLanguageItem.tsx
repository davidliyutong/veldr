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
import { locale, t } from '@host/i18n';
import { setSetting, useSettings } from '@host/settings';
import { captureWrite } from '@host/writeContext';
import { useStore } from '@host/windowState';
import { disabledTriggerProps, pick, Tooltip, type DisabledReason } from '@workspace/ui';
import { defaultTargetLanguage } from './api';
import { languagePickerItems, languageTagRow } from './LanguagePicker';
import { canonicalLanguageTag, languageLabel } from './languages';

const KEY = 'ai.translate.defaultLanguage';

export function TranslateLanguageItem() {
  const setting = useSettings((s) => String(s.values[KEY]?.value ?? ''));
  const locked = useSettings((s) => Boolean(s.values[KEY]?.locked));
  const flag = useSettings((s) => s.defs.find((d) => d.key === KEY)?.flag);
  const configured = useSettings((s) => Boolean(s.values['purpose.ai.translate']?.value));
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  if (!configured) return null;

  const name = languageLabel(defaultTargetLanguage(locale, setting));
  const title = t(setting ? 'ai.translate.statusTitle' : 'ai.translate.statusTitleFollow', { language: name });
  const reason: DisabledReason | undefined = locked ? { text: t('settings.lockedByFlag', { flag: `--${flag ?? KEY}` }) } : undefined;
  const choose = async () => {
    const anchor = button.current;
    const current = captureWrite();
    if (!anchor || !current() || locked) return;
    const items = languagePickerItems(setting, true);
    setOpen(true);
    const chosen = await pick(anchor, {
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
    const latest = useSettings.getState();
    if (anchor !== button.current || !current() || latest.values[KEY]?.locked || !latest.values['purpose.ai.translate']?.value) return;
    if ((latest.values[KEY]?.value ?? '') !== setting) {
      useStore.getState().toast(t('settings.editConflict'));
      return;
    }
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
