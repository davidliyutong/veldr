// A searchable list of target languages (components/Picker.tsx): the
// common ones by their names, found also by their own names and codes, a
// row that takes any other language by its tag, and, where a setting may
// leave it to the interface, "Follow interface language" ('').
import { useMemo } from 'react';
import { locale, t } from '../../i18n';
import { Picker, type PickerItem } from '../../components/Picker';
import type { SettingControlProps } from '../api';
import { defaultTargetLanguage } from './api';
import { canonicalLanguageTag, languageLabel, languageOptions } from './languages';

export interface LanguagePickerProps {
  /** A tag, or '' to follow the interface's language (with follow). */
  value: string;
  onChange(value: string): void;
  /** Offers "Follow interface language" (''). */
  follow?: boolean;
  disabled?: boolean;
  className?: string;
  'aria-label'?: string;
}

export function languagePickerItems(value: string, follow: boolean, uiLocale: string = locale): PickerItem[] {
  const items: PickerItem[] = [];
  if (follow) items.push({ value: '', label: t('ai.lang.follow'), description: languageLabel(defaultTargetLanguage(uiLocale), uiLocale) });
  for (const o of languageOptions(uiLocale)) {
    items.push({ value: o.code, label: o.label, description: o.native !== o.label ? o.native : undefined, keywords: o.keywords });
  }
  // A language chosen by its tag stays listed (first) while it is the value.
  if (value && !items.some((i) => i.value.toLowerCase() === value.toLowerCase())) {
    items.splice(follow ? 1 : 0, 0, { value, label: languageLabel(value, uiLocale), description: value });
  }
  return items;
}

export function LanguagePicker({ value, onChange, follow = false, disabled, className, 'aria-label': ariaLabel }: LanguagePickerProps) {
  const items = useMemo(() => languagePickerItems(value, follow), [value, follow]);
  const create = (query: string) => {
    const tag = canonicalLanguageTag(query);
    if (!tag || items.some((i) => i.value.toLowerCase() === tag.toLowerCase())) return undefined;
    return t('ai.lang.useCode', { code: tag });
  };
  return (
    <Picker
      items={items}
      value={value}
      onChange={onChange}
      create={create}
      onCreate={(query) => {
        const tag = canonicalLanguageTag(query);
        if (tag && tag !== value) onChange(tag);
      }}
      placeholder={t('ai.lang.search')}
      emptyText={t('ai.lang.noMatch')}
      label={ariaLabel ?? t('ai.translate.targetLanguage')}
      aria-label={ariaLabel ?? t('ai.translate.targetLanguage')}
      disabled={disabled}
      className={`ai-lang-picker ${className ?? ''}`}
    />
  );
}

/** The control of ai.translate.defaultLanguage in Settings: the list,
 * following the interface's language by default. */
export function DefaultLanguageControl({ value, disabled, onChange }: SettingControlProps) {
  return (
    <LanguagePicker
      follow
      value={typeof value === 'string' ? value : ''}
      disabled={disabled}
      aria-label={t('settings.ai.translate.defaultLanguage')}
      onChange={(v) => onChange(v)}
    />
  );
}
