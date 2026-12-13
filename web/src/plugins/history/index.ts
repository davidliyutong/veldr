// The terminal history plugin: snapshots of the terminals' output that
// machines keep on their disks (backend/features/history), shown above the
// new shell of a terminal whose program was replaced when its terminal
// core started again (follow.ts), with its settings page (section
// "history") and what it ends with (SettingsExtra.tsx).
import type { PluginDef } from '../api';
import { manifestBase, manifestSettings } from '../lazy';
import { HistoryFollower } from './follow';
import { historyManifest } from './manifest';
import { HistorySettingsExtra } from './SettingsExtra';

export const historyPlugin: PluginDef = {
  ...manifestBase(historyManifest),
  // In a machine's scope too: the snapshots it shows are that machine's.
  settings: manifestSettings(historyManifest.settings, { extra: HistorySettingsExtra }),
  // Draws nothing: it follows the snapshots while the plugin is on.
  overlays: [{ ...historyManifest.overlays[0], component: HistoryFollower }],
};
