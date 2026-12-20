// Lightweight static manifest for the AI Assistant plugin: shared by the lazy
// shell in plugins/index.ts and the full plugin in index.ts so the terminal
// header dictation slot (ai.dictation), result view metadata, and commands
// never drift or jump on load.
import { Sparkles } from 'lucide-react';
import type { LazyPluginStub } from '@host/manifest';
import { dictationAvailable } from './available';
import { RESULT_ICON, RESULT_VIEW, resultIconFor, resultTitle } from './resultView';

/** The command whose keys push-to-talk follows (backend/kernel/config/keybindings). */
export const PUSH_TO_TALK = 'ai.pushToTalk';

export const aiManifest = {
  id: 'ai',
  title: 'ai.title',
  description: 'ai.description',
  icon: Sparkles,
  activationEvents: ['onStartupFinished'],
  settings: { section: 'ai', hasLayout: true, controlKeys: ['ai.translate.defaultLanguage', 'ai.commit.language'] },
  overlays: [{ id: 'ai.host' }],
  // A result pinned as a pane is named before the plugin loads.
  paneViews: {
    [RESULT_VIEW]: {
      icon: RESULT_ICON,
      iconFor: (_m, v) => resultIconFor(v),
      title: (_m, v) => resultTitle(v),
    },
  },
  statusWidgets: [{ id: 'ai.translate', title: 'ai.translate.statusWidget', priority: 15 }],
  receivesMessages: true,
} as const satisfies LazyPluginStub;

export const speechManifest = {
  id: 'speech',
  title: 'ai.title',
  icon: Sparkles,
  enableSetting: null,
  activationEvents: ['onStartupFinished'],
  overlays: [{ id: 'ai.speech' }],
  // Dictation, which the user turned on to speak to the terminal often,
  // stays after Continue in Chat and VS Code's (plugins/api.ts).
  headerActions: [{ id: 'ai.dictation', priority: 35 }],
  // Push-to-talk's command (plugins/ai/index.ts): a chord or a key a
  // browser pane forwards runs it, before the plugin loads too.
  commands: { [PUSH_TO_TALK]: { enabled: dictationAvailable } },
} as const satisfies LazyPluginStub;
