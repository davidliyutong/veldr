// Shared by lazy commands, editor actions and push-to-talk.
import { useSettings } from '@host/settings';

export const dictationAvailable = (): boolean => Boolean(useSettings.getState().values['purpose.ai.speech']?.value);
