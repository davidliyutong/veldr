import type { ComponentType } from 'react';
import type { SyncAnchor } from '@workspace/session-views/editor/scrollSync';
import type { MessageKey } from '../i18n';

/** The editor owns the live buffer and scroll container. Renderers receive
 * a read-only version and own the mapping from their DOM to source lines. */
export interface EditorPreview {
  language: string;
  setting: string;
  labels: Record<'modes' | 'preview' | 'split' | 'source' | 'previewShort' | 'splitShort' | 'sourceShort', MessageKey>;
  matches(path: string): boolean;
  Body: ComponentType<{
    machine: string;
    directory: string;
    text: string;
    onOpenPath: (path: string, line?: number, col?: number) => void;
  }>;
  ready(el: HTMLElement): boolean;
  anchors(el: HTMLElement): SyncAnchor[];
}

/** Multiple claimants cannot silently pick a renderer by import order. */
export function previewFor<T extends Pick<EditorPreview, 'matches'>>(path: string, providers: readonly T[]) {
  const matched = providers.filter((p) => p.matches(path));
  return matched.length === 1 ? matched[0] : undefined;
}
