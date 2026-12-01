// The status bar's translation language (ai.translate.defaultLanguage),
// shown while translation has a model: the language translations go to,
// and a click that chooses another from the same searchable list as
// Settings (its first row follows the interface's language). Each result
// can still switch its own (ResultOverlay.tsx).
import { useRef } from 'react';
import { Languages } from 'lucide-react';
import { locale, t } from '../../i18n';
import { setSetting, useSettings } from '../../settings';
import { useStore } from '../../state/store';
import { pick } from '../../components/Picker';
import { defaultTargetLanguage } from './api';
import { languagePickerItems, languageTagRow } from './LanguagePicker';
import { canonicalLanguageTag, languageLabel } from './languages';

const KEY = 'ai.translate.defaultLanguage';

export function TranslateLanguageItem() {
  const setting = useSettings((s) => String(s.values[KEY]?.value ?? ''));
  const locked = useSettings((s) => Boolean(s.values[KEY]?.locked));
  const configured = useSettings((s) => Boolean(s.values['purpose.ai.translate']?.value));
  const viewOnly = useSettings((s) => s.viewOnly);
  const button = useRef<HTMLButtonElement>(null);
  if (!configured) return null;

  const name = languageLabel(defaultTargetLanguage(locale, setting));
  const title = t(setting ? 'ai.translate.statusTitle' : 'ai.translate.statusTitleFollow', { language: name });
  const choose = async () => {
    if (!button.current) return;
    const items = languagePickerItems(setting, true);
    const chosen = await pick(button.current, {
      items,
      value: setting,
      placeholder: t('ai.lang.search'),
      emptyText: t('ai.lang.noMatch'),
      label: t('ai.translate.targetLanguage'),
      create: (query) => languageTagRow(items, query),
    });
    const value = typeof chosen === 'object' ? canonicalLanguageTag(chosen.create) : chosen;
    if (value === undefined || value === setting) return;
    const err = await setSetting(KEY, value);
    if (err) useStore.getState().toast(err);
  };

  return (
    <button
      ref={button}
      type="button"
      className="status-command ai-translate-status"
      title={title}
      aria-label={title}
      disabled={viewOnly || locked}
      onClick={() => void choose()}
    >
      <Languages aria-hidden />
      <span>{name}</span>
    </button>
  );
}
