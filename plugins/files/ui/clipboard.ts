// @state file-clipboard | Window and selection identity | copy, cut, cancel or completion | select again | release completed sources only | Explorer selection
import { create } from 'zustand';

export interface Clipboard {
  /** Stable across partial pastes of this selection only. */
  marker?: string;
  m: string;
  paths: string[];
  cut: boolean;
}

// All explorer instances observe the same selection even if the originating
// pane disappears. Never serialize a cut or derive one from plain text.
export const useFileClipboard = create<Clipboard | undefined>(() => undefined);
export function setClipboard(value: Clipboard | undefined) {
  useFileClipboard.setState(value, true);
}
