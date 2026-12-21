// The settings the conversation view reads wherever it is drawn (a chat
// pane, the terminal preview's curtain).
import { builtinDefaults, useSettings } from '../core/settings';

type Values = ReturnType<typeof useSettings.getState>['values'];

/** Whether the view draws the messages' minimap (chat.minimap, on by default). */
export const minimapEnabled = (values: Values): boolean => (values['chat.minimap']?.value ?? builtinDefaults['chat.minimap']) !== false;
