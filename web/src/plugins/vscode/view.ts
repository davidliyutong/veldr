// Lightweight VS Code view constants, icon and metadata helpers safe to import
// from web/src/plugins/index.ts without pulling frames, bridge, or CodeLayer
// into the main entry chunk.
import { createElement } from 'react';
import codium from '../../assets/vscodium/codium.svg?raw';
import { useStore } from '../../state/store';
import { folderName, type PluginView } from '../../workbench/layout';
import './vscode.css';

export const VSCODE_PLUGIN = 'vscode';
export const CODE_VIEW = 'code';

const codiumPath = /\sd="([^"]+)"/.exec(codium)?.[1] ?? '';

/** VS Code: VSCodium's logo, sized and colored like a lucide icon. */
export function CodeIcon({ className = '' }: { className?: string }) {
  return createElement(
    'svg',
    { className: `lucide code-icon ${className}`, viewBox: '0 0 100 100', 'aria-hidden': 'true' },
    createElement('path', { fill: 'currentColor', d: codiumPath }),
  );
}

/** Folder shown by an adapted VS Code pane view, or undefined when empty. */
export function codePaneFolder(view: PluginView): string | undefined {
  return typeof view.folder === 'string' && view.folder ? view.folder : undefined;
}

/** Short tab/header title of a VS Code pane (its folder's display name). */
export function codePaneTitle(m: string, view: PluginView): string {
  const folder = typeof view.folder === 'string' ? view.folder : '';
  return folderName(folder, useStore.getState().machines[m]?.info?.home);
}
