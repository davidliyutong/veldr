// A pinned result's pane as the tabs and headers name it (ResultPane.tsx),
// also before the plugin loads (its stub in plugins/index.ts): the leaf
// holds only the task and a translation's language (pinned.ts keeps the
// result).
import { Languages, Sparkles } from 'lucide-react';
import { t } from '../../i18n';
import type { PluginView } from '../../workbench/layout';
import { languageLabel } from './languages';

/** The plugin's id (index.ts), which its panes' leaves name. */
export const AI_PLUGIN = 'ai';
/** The AI plugin's pane kind of a pinned result. */
export const RESULT_VIEW = 'result';

/** A pinned result's title: the task's, with a translation's language. */
export function resultTitle(view: PluginView): string {
  if (view.task !== 'translate') return t('ai.explain.title');
  const title = t('ai.translate.title');
  return typeof view.lang === 'string' && view.lang ? `${title} · ${languageLabel(view.lang)}` : title;
}

/** A pinned translation's icon (an explanation's is the plugin's). */
export const resultIconFor = (view: PluginView) => (view.task === 'translate' ? Languages : undefined);

export const RESULT_ICON = Sparkles;
