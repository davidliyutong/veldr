// The AI assistant's settings (docs/features/43-ai-assistant.md). Which
// model each task uses is a purpose of the AI provider registry
// (purpose.ai.<task>, backend/features/providers): one value names the
// provider and its model, '' is off; purpose.ai.<task>.fallback names the
// backup it runs on when that one cannot. Here: how commit messages are
// written, the translation's default language, dictation's polish, and
// inline completion's tuning. Dictation's push-to-talk is a command with
// keys (ai.pushToTalk, kernel/config/keybindings), bound where every other
// key is.
import { bool, defineModule, enumOf, int, text, type Setting } from '#kernel/config/settings/index.ts';
import { PURPOSES_SECTION, purposeSettings } from '#features/providers/purpose.ts';
import type { PurposeDecl } from '#features/providers/types.ts';

/** Text tasks, each a purpose of its own. */
export const AI_TEXT_TASKS = ['commit', 'review', 'explain', 'translate', 'polish'] as const;
export type AiTextTask = (typeof AI_TEXT_TASKS)[number];

/** The AI assistant's purposes: its text tasks, inline completion and
 * dictation. Each that more than one model can serve takes a backup;
 * dictation has one model that transcribes (the local engine's). */
export const AI_PURPOSES: readonly PurposeDecl[] = [
  // An agent may run on its own default model.
  ...AI_TEXT_TASKS.map((task, i): PurposeDecl => ({
    id: `ai.${task}`,
    plugin: 'ai',
    needs: 'text',
    order: 100 + i,
    allowDefault: true,
    fallback: true,
  })),
  { id: 'ai.complete', plugin: 'ai', needs: 'fim', order: 110, fallback: true },
  { id: 'ai.speech', plugin: 'ai', needs: 'speech', order: 111 },
];

export const taskPurpose = (task: AiTextTask | 'complete' | 'speech'): string => `ai.${task}`;

/** Whether inline completion goes past the cursor's line: auto continues
 * on an empty line only. */
export const COMPLETE_MULTILINE = ['auto', 'never', 'always'] as const;

/** How a generated commit message is laid out: standard (a subject line,
 * a few bullets for several changes), conventional (Conventional
 * Commits), oneLine (the subject alone) or custom (as
 * ai.commit.instructions say). */
export const COMMIT_FORMATS = ['standard', 'conventional', 'oneLine', 'custom'] as const;
export type CommitFormat = (typeof COMMIT_FORMATS)[number];

/** The most recent commits' subjects a commit prompt may carry. */
export const MAX_COMMIT_HISTORY = 50;

/** The staged diff a commit prompt carries, in KiB: 64 by default (about
 * 16k tokens), less for a model of a small context (the local engine's
 * has 8k tokens), at most 256 (the most the hub reads of one file). */
export const COMMIT_DIFF_KIB = { default: 64, min: 4, max: 256 } as const;

const LANG_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/;

function validLanguage(v: string): string | undefined {
  if (v === '') return undefined;
  return LANG_RE.test(v) ? undefined : 'language must be empty (follow the interface) or a language code such as en or zh-CN';
}

const section = 'ai';

const own: Record<string, Setting> = {
  // Subscriptions: opt-in access for shared-auth / Keychain-bound CLIs (e.g. agy).
  'ai.allowOptInSubscriptions': bool({ owner: 'backend', default: false, section, group: 'aiSubscriptions', order: 15 }),
  // Commit messages (prompts.ts buildCommitPrompt): the defaults give the standard prompt.
  'ai.commit.format': enumOf(COMMIT_FORMATS, { owner: 'backend', default: 'standard', section, group: 'aiCommit', order: 20 }),
  'ai.commit.instructions': text({ owner: 'backend', default: '', multiline: true, section, group: 'aiCommit', order: 21 }),
  'ai.commit.language': text({ owner: 'backend', default: '', section, group: 'aiCommit', order: 22, growing: true, check: validLanguage }),
  'ai.commit.historyCommits': int({ owner: 'backend', default: 0, min: 0, max: MAX_COMMIT_HISTORY, section, group: 'aiCommit', order: 23 }),
  'ai.commit.maxDiffKiB': int({ owner: 'backend', ...COMMIT_DIFF_KIB, section, group: 'aiCommit', order: 24, advanced: true }),
  'ai.translate.defaultLanguage': text({
    owner: 'ui',
    default: '',
    section,
    group: 'aiTranslate',
    order: 30,
    growing: true,
    check: validLanguage,
  }),
  'ai.speech.autoPolish': bool({ owner: 'ui', default: false, section, group: 'aiSpeech', order: 43 }),
  // Inline completion. The local engine evaluates the whole prompt for
  // every request, so the context is what latency follows: about 1k
  // tokens, whole lines filled around the cursor (web/src/plugins/ai/
  // inlineComplete.ts), keeps small models' quality; the most is what the
  // hub takes (8 KiB before the cursor and 4 KiB after, at 4 bytes a
  // token). 64 tokens covers a few lines.
  'ai.complete.debounceMs': int({
    owner: 'ui',
    default: 300,
    min: 100,
    max: 1500,
    section,
    group: 'aiComplete',
    order: 50,
    advanced: true,
  }),
  'ai.complete.contextTokens': int({
    owner: 'ui',
    default: 1024,
    min: 256,
    max: 3072,
    step: 256,
    section,
    group: 'aiComplete',
    order: 51,
    advanced: true,
  }),
  'ai.complete.maxTokens': int({ owner: 'backend', default: 64, min: 16, max: 256, section, group: 'aiComplete', order: 53 }),
  'ai.complete.multiline': enumOf(COMPLETE_MULTILINE, { owner: 'ui', default: 'auto', section, group: 'aiComplete', order: 54 }),
};

/** What the commit task's prompt follows (ai.commit.*). */
export interface CommitSettings {
  format: CommitFormat;
  /** The user's own instructions ('' for none). */
  instructions: string;
  /** A language tag, or '' to follow the request's (the interface's). */
  language: string;
  /** How many recent commits' subjects show the repository's style (0: none). */
  historyCommits: number;
  maxDiffBytes: number;
}

/** The commit settings as the store holds them (validated there). */
export function commitSettings(s: { string(key: never): string; number(key: never): number }): CommitSettings {
  const format = s.string('ai.commit.format' as never);
  return {
    format: (COMMIT_FORMATS as readonly string[]).includes(format) ? (format as CommitFormat) : 'standard',
    instructions: s.string('ai.commit.instructions' as never).trim(),
    language: s.string('ai.commit.language' as never),
    historyCommits: s.number('ai.commit.historyCommits' as never),
    maxDiffBytes: s.number('ai.commit.maxDiffKiB' as never) << 10,
  };
}

export const settings = defineModule({
  sections: [{ id: section, order: 76, domain: 'ai', plugin: 'ai' }, PURPOSES_SECTION],
  settings: { ...own, ...purposeSettings(AI_PURPOSES) },
});
