// Context menu contributions owned by the VS Code plugin.
import { FileDiff, GitGraph, Power, RotateCw } from 'lucide-react';
import type { MenuEntry } from '../../contextMenu';
import { t } from '../../i18n';
import { keyHint } from '../../keymap';
import { useStore } from '../../state/store';
import type { PluginView } from '../../term/layout';
import { mediaExt } from '../../terminal/links';
import type { PluginMenusDef } from '../api';
import { openCode, openDiff, openGitGraph, openInCode, reloadCode, stopCode } from './actions';
import { CodeIcon } from './view';

const hint = (command: string) => keyHint(command) || undefined;

/** Pane/tab menu items for a VS Code pane (PaneViewDef.menu). */
export function codePaneMenu(m: string, view: PluginView): MenuEntry[] {
  const machine = useStore.getState().machines[m]?.label ?? m;
  return [
    { label: t('code.reload'), icon: <RotateCw />, run: () => reloadCode(m, view.id) },
    { label: t('code.stopAsk', { machine }), icon: <Power />, run: () => void stopCode(m) },
  ];
}

/** Core context-menu slot contributions (PluginDef.menus). */
export const vscodeMenus: PluginMenusDef = {
  terminalPane: ({ m, pane, cwd }) => [
    { label: t('command.code.open'), hint: hint('code.open'), icon: <CodeIcon />, run: () => void openCode(m, cwd) },
    { label: t('command.code.diff'), hint: hint('code.diff'), icon: <FileDiff />, run: () => void openDiff(m, cwd, pane) },
    { label: t('command.code.gitGraph'), hint: hint('code.gitGraph'), icon: <GitGraph />, run: () => void openGitGraph(m, cwd, pane) },
  ],
  machine: ({ m, label, ready }) =>
    ready ? [{ label: t('code.stopAsk', { machine: label }), icon: <Power />, run: () => void stopCode(m) }] : [],
  workspace: ({ m, dir }) => (dir ? [{ label: t('command.code.open'), icon: <CodeIcon />, run: () => void openCode(m, dir) }] : []),
  terminalTab: ({ m, directory }) =>
    directory ? [{ label: t('command.code.open'), icon: <CodeIcon />, run: () => void openCode(m, directory) }] : [],
  filePath: ({ m, path, line, col, from, isDir, includeMedia, labelStyle }) => {
    if (useStore.getState().viewOnly) return [];
    if (!isDir && !includeMedia && mediaExt.test(path)) return [];
    const name = path.split('/').pop() || path;
    const label = labelStyle === 'named' ? t('code.openNamed', { name }) : t('code.openInCode');
    return [
      {
        label,
        icon: <CodeIcon />,
        run: () => void (isDir ? openCode(m, path) : openInCode(m, path, line, col, from)),
      },
    ];
  },
};
