// The menu of a path a pane shows: its header's folder or file, a chat's
// folder. Apart from menus.tsx so that plugins' headers can use it.

import { createElement } from 'react';
import { Copy } from 'lucide-react';
import type { MenuEntry } from '@workspace/ui/contextMenu';
import { t } from '../i18n';
import { FileExplorerService, FileOpenerService, serviceRegistry } from '../plugin-host/platform';
import { copyWithFeedback } from '@workspace/ui/toast';

/** The File Explorer's menu of path on machine m (Open in VS Code and
 * Terminal, Copy Path, Reveal in Explorer and in the system's file
 * manager), else Copy Path. */
export function pathMenu(m: string, path: string, isDir: boolean): MenuEntry[] {
  const provider = serviceRegistry.peek(FileExplorerService) ?? serviceRegistry.peek(FileOpenerService);
  if (provider?.fileMenuEntries) return provider.fileMenuEntries(m, [path], { isDir: () => isDir });
  return [
    {
      label: t('menu.copyPath'),
      icon: createElement(Copy),
      run: () => void copyWithFeedback(path, { done: t('pane.pathCopied', { path }) }),
    },
  ];
}
