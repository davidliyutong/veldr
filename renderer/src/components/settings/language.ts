// The display language's options (appearance.language, docs/features/13):
// each language written in itself ("English", "简体中文"), then its name in
// the UI's language where that differs, so that someone who cannot read the
// language the UI is in still finds their own; first "Auto (system: …)",
// naming the language the system asks for. A set that grows with every
// translation, so it is a dropdown (the setting is `growing`).
import { locales, localeName, systemLocale, t } from '../../i18n';
import type { DropdownItem } from '@workspace/ui';

export const LANGUAGE_KEY = 'appearance.language';

/** A language of the UI named in itself. */
const ownName = (id: string) => locales.find((l) => l.id === id)?.label ?? id;

/** The options of the language setting, in its values' order. */
export function languageItems(values: readonly string[]): DropdownItem[] {
  return values.map((v) => {
    if (v === 'auto') return { value: v, label: t('settings.appearance.language.autoSystem', { language: ownName(systemLocale()) }) };
    const own = ownName(v);
    const here = localeName(v);
    return { value: v, label: own, ...(here !== own ? { description: here } : {}), keywords: v };
  });
}
