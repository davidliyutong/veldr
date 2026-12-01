// Whether voice dictation can start: the page may change things (not a
// viewer) and dictation has a model (purpose.ai.speech). Every way into it
// asks this one check: push-to-talk's keys (pushToTalk.ts), its command
// ai.pushToTalk (a chord, a key a browser pane forwards; before the plugin
// loads too, plugins/index.ts), the palette's items and the editors'
// Dictate. A small module of its own, so the plugin's stub can ask it
// without loading the plugin.
import { useSettings } from '../../settings';
import { useStore } from '../../state/store';

export const dictationAvailable = (): boolean =>
  !useStore.getState().viewOnly && Boolean(useSettings.getState().values['purpose.ai.speech']?.value);
