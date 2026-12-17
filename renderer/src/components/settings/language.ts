// The display language's options (appearance.language, docs/features/13):
// delegates to @workspace/ui/locale's shared languageOptions builder.
import { languageOptions } from '@workspace/ui/locale';
import { locale, t } from '../../i18n';
import type { DropdownItem } from '@workspace/ui';

export const LANGUAGE_KEY = 'appearance.language';

/** The options of the language setting, in its values' order. */
export function languageItems(values: readonly string[]): DropdownItem[] {
  return languageOptions(values, locale, (language) => t('settings.appearance.language.autoSystem', { language }));
}
