// Hub AI Assistant built-in plugin definition (default off).
import { Sparkles } from 'lucide-react';
import { t } from '../../i18n';
import { useSettings } from '../../settings';
import { useStore } from '../../state/store';
import type { PaletteItem, PluginDef } from '../api';
import { useDictation } from './dictation';
import { AiHostBridge } from './HostBridge';
import { DefaultLanguageControl } from './LanguagePicker';
import { AiSettingsPage } from './SettingsPage';
import { TerminalSpeechButton } from './SpeechButton';
import { useAi } from './state';

export const aiPlugin: PluginDef = {
  id: 'ai',
  title: 'ai.title',
  description: 'ai.description',
  icon: Sparkles,
  settings: {
    section: 'ai',
    layout: AiSettingsPage,
    controls: { 'ai.translate.defaultLanguage': DefaultLanguageControl },
  },
  statusItems: [AiHostBridge],
  headerActions: [TerminalSpeechButton],
  paletteItems(): PaletteItem[] {
    if (useStore.getState().viewOnly) return [];
    if (!useSettings.getState().values['purpose.ai.speech']?.value) return [];
    const phase = useDictation.getState().phase;
    const listening = phase === 'connecting' || phase === 'listening';
    const items: PaletteItem[] = [
      {
        id: 'ai:dictation',
        label: t(listening ? 'ai.speech.commandPause' : phase === 'paused' ? 'ai.speech.commandResume' : 'ai.speech.commandStart'),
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
