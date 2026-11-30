// The AI assistant's settings (docs/features/43-ai-assistant.md). Which
// model each task uses is a purpose of the AI provider registry
// (purpose.ai.<task>, backend/features/providers): one value names the
// provider and its model, '' is off. Here: the translation's default
// language, dictation's push-to-talk and polish, and inline completion's
// tuning.
import { bool, defineModule, enumOf, int, text, type Setting } from '#kernel/config/settings/index.ts';
import { PURPOSES_SECTION, purposeSettings } from '#features/providers/purpose.ts';
import type { PurposeDecl } from '#features/providers/types.ts';

/** Text tasks, each a purpose of its own. */
export const AI_TEXT_TASKS = ['commit', 'review', 'explain', 'translate', 'polish'] as const;
export type AiTextTask = (typeof AI_TEXT_TASKS)[number];

/** The AI assistant's purposes: its text tasks, inline completion and dictation. */
export const AI_PURPOSES: readonly PurposeDecl[] = [
  // An agent may run on its own default model.
  ...AI_TEXT_TASKS.map((task, i): PurposeDecl => ({ id: `ai.${task}`, plugin: 'ai', needs: 'text', order: 100 + i, allowDefault: true })),
  { id: 'ai.complete', plugin: 'ai', needs: 'fim', order: 110 },
  { id: 'ai.speech', plugin: 'ai', needs: 'speech', order: 111 },
];

export const taskPurpose = (task: AiTextTask | 'complete' | 'speech'): string => `ai.${task}`;

/** Push-to-talk global trigger options for realtime speech dictation. */
export const SPEECH_PUSH_TO_TALK = ['option', 'off'] as const;
export type SpeechPushToTalk = (typeof SPEECH_PUSH_TO_TALK)[number];

/** Whether inline completion goes past the cursor's line: auto continues
 * on an empty line only. */
export const COMPLETE_MULTILINE = ['auto', 'never', 'always'] as const;

const LANG_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/;

function validLanguage(v: string): string | undefined {
  if (v === '') return undefined;
  return LANG_RE.test(v) ? undefined : 'language must be empty (follow the interface) or a language code such as en or zh-CN';
}

const section = 'ai';

const own: Record<string, Setting> = {
  'ai.translate.defaultLanguage': text({ owner: 'ui', default: '', section, group: 'aiTranslate', order: 30, check: validLanguage }),
  'ai.speech.pushToTalk': enumOf(SPEECH_PUSH_TO_TALK, { owner: 'ui', default: 'option', section, group: 'aiSpeech', order: 42 }),
  'ai.speech.autoPolish': bool({ owner: 'ui', default: false, section, group: 'aiSpeech', order: 43 }),
  // Inline completion. The local engine evaluates the whole prompt for
  // every request, so the context is what latency follows: about 1k
  // tokens (40 lines before, 15 after) keeps small models' quality, and 64
  // tokens covers a few lines.
  'ai.complete.debounceMs': int({ owner: 'ui', default: 300, min: 100, max: 1500, section, group: 'aiComplete', order: 50 }),
  'ai.complete.prefixLines': int({ owner: 'ui', default: 40, min: 10, max: 200, section, group: 'aiComplete', order: 51 }),
  'ai.complete.suffixLines': int({ owner: 'ui', default: 15, min: 0, max: 100, section, group: 'aiComplete', order: 52 }),
  'ai.complete.maxTokens': int({ owner: 'backend', default: 64, min: 16, max: 256, section, group: 'aiComplete', order: 53 }),
  'ai.complete.multiline': enumOf(COMPLETE_MULTILINE, { owner: 'ui', default: 'auto', section, group: 'aiComplete', order: 54 }),
};

export const settings = defineModule({
  sections: [{ id: section, order: 76, plugin: 'ai' }, PURPOSES_SECTION],
  settings: { ...own, ...purposeSettings(AI_PURPOSES) },
});
