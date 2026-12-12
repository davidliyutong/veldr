// Hub AI Assistant built-in plugin definition (default off).
import { Sparkles } from 'lucide-react';
import { t } from '../../i18n';
import { keyHint } from '../../keymap';
import type { PaletteItem, PluginDef } from '../api';
import { dictationAvailable } from './available';
import { useDictation } from './dictation';
import { AiHostBridge } from './HostBridge';
import { DefaultLanguageControl } from './LanguagePicker';
import { RESULT_VIEW } from './pinned';
import { PUSH_TO_TALK } from './pushToTalk';
import { resultPaneView } from './ResultPane';
import { AiSettingsPage } from './SettingsPage';
import { TerminalSpeechButton } from './SpeechButton';
import { useAi } from './state';
import { TranslateLanguageItem } from './TranslateLanguageItem';

export const aiPlugin: PluginDef = {
  id: 'ai',
  title: 'ai.title',
  description: 'ai.description',
  icon: Sparkles,
  activationEvents: ['onStartupFinished'],
  settings: {
    section: 'ai',
    layout: AiSettingsPage,
    controls: { 'ai.translate.defaultLanguage': DefaultLanguageControl, 'ai.commit.language': DefaultLanguageControl },
  },
  overlays: [{ id: 'ai.host', component: AiHostBridge }],
  // A result of Explain or Translate pinned beside the work (the result
  // card's Pin as Pane).
  paneViews: { [RESULT_VIEW]: resultPaneView },
  statusItems: [{ id: 'ai.translate', title: 'ai.translate.statusWidget', component: TranslateLanguageItem, priority: 15 }],
  // Dictation, which the user turned on to speak to the terminal often,
  // stays after Continue in Chat and VS Code's (plugins/api.ts).
  headerActions: [{ id: 'ai.dictation', component: TerminalSpeechButton, priority: 35 }],
  commands: {
    // Its keys are held or tapped (pushToTalk.ts); a chord of several
    // strokes (from terminals, editors and fields alike) and a key a browser
    // pane forwards, whose release the page does not see, run it here: it
    // starts, pauses or resumes listening. It can whenever dictation can.
    // Held down (gestures), it is no item of the palette, whose own items
    // below do that by name.
    [PUSH_TO_TALK]: {
      enabled: dictationAvailable,
      run() {
        if (dictationAvailable()) void useDictation.getState().toggle();
      },
    },
  },
  paletteItems(): PaletteItem[] {
    if (!dictationAvailable()) return [];
    const phase = useDictation.getState().phase;
    const listening = phase === 'connecting' || phase === 'listening';
    const items: PaletteItem[] = [
      {
        id: 'ai:dictation',
        label: t(listening ? 'ai.speech.commandPause' : phase === 'paused' ? 'ai.speech.commandResume' : 'ai.speech.commandStart'),
        hint: keyHint(PUSH_TO_TALK) || undefined,
        run: () => void useDictation.getState().toggle(),
      },
    ];
    if (phase === 'listening' || phase === 'connecting' || phase === 'paused')
      items.push({ id: 'ai:dictation-end', label: t('ai.speech.commandEnd'), run: () => void useDictation.getState().finish() });
    return items;
  },
  onMessage(_m, data) {
    useAi.getState().handleHubMessage(data);
  },
};
