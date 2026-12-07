// The desktop app's answers to what the conversation view, rendered
// Markdown, terminals and the terminal preview ask of the client they run in
// (conversation/host.ts, markdown/host.ts, vt/host.ts,
// components/terminalPreview/host.ts): the transcript's menu, Cmd+F, a file
// link's Open in VS Code, web links through the browser plugin, machines'
// images through the media cache, a terminal's context menu and links,
// programs' clipboard writes by the setting, told in toasts, and the
// terminals' records, view-only, the settings, opening files and switching
// an agent to a chat for the preview's curtain. Imported once by the app's
// entry (main.tsx), before anything is rendered; a test of those views that
// needs them imports it too.
import { createElement } from 'react';
import { actions } from './actions';
import { PaneFindBar } from './components/FindBar';
import { CodeIcon } from './components/icons';
import { MachineImage } from './components/MachineImage';
import { PREVIEW_CYCLE_COMMAND } from './components/terminalPreview/cycle';
import { setTerminalPreviewHost } from './components/terminalPreview/host';
import { openMenu } from './contextMenu';
import { setConversationHost } from './conversation/host';
import { transcriptContextMenu } from './conversation/transcriptMenu';
import { useFindTarget } from './findTarget';
import { t } from './i18n';
import { isCommandKey } from './keymap';
import { setMarkdownHost } from './markdown/host';
import { surfaceMenu } from './menus';
import { activeChatTarget, switchActiveCliToChat } from './plugins/agents/switchToChat';
import { minimapEnabled } from './plugins/chat/api';
import { isPluginOn } from './plugins/registry';
import { getPrefs } from './prefs';
import { pointAnchor } from './selectionActions';
import { useSettings } from './settings';
import { useStore } from './state/store';
import { terms, useTerms } from './state/terms';
import { mediaExt } from './terminal/links';
import { openLink, openWebLink } from './terminal/openLink';
import { setVtHost } from './vt/host';

setConversationHost({
  transcriptMenu: transcriptContextMenu,
  useFindTarget,
  FindBar: PaneFindBar,
  openSettings: (target) => useStore.getState().openSettings(target),
});

setMarkdownHost({
  pathMenuEntries: (base, target) =>
    base?.m && !mediaExt.test(target.path) && isPluginOn('vscode')
      ? [
          {
            label: t('conversation.menu.openInCode'),
            icon: createElement(CodeIcon),
            run: () => void actions.openInCode(base.m, target.path, target.line, target.col),
          },
        ]
      : [],
  openWebLink,
  MachineImage,
});

setVtHost({
  contextMenu: (ev, menu) =>
    openMenu(
      ev,
      surfaceMenu({
        ctx: menu.ctx,
        link: menu.link,
        copy: menu.copy,
        paste: menu.paste,
        find: menu.find,
        selectAll: menu.selectAll,
        clear: menu.clear,
        // A result about the selection shows by the pointer.
        selection: menu.selection ? { text: menu.selection, anchor: pointAnchor(ev.clientX, ev.clientY) } : undefined,
      }),
    ),
  openLink,
  programClipboard: () => getPrefs().programClipboard,
  toast: (message, action, ttl) => useStore.getState().toast(message, action, ttl),
  dismissToast: (id) => useStore.setState((s) => ({ toasts: s.toasts.filter((x) => x.id !== id) })),
});

setTerminalPreviewHost({
  useRecord: (m, terminal) => useTerms((s) => s.machines[m]?.terminals[terminal]),
  record: (m, terminal) => useTerms.getState().machines[m]?.terminals[terminal],
  useViewOnly: () => useStore((s) => s.viewOnly),
  viewOnly: () => useStore.getState().viewOnly,
  useEnabled: () => useSettings((s) => s.values['plugins.agents.enabled']?.value !== false),
  useMinimap: () => useSettings((s) => minimapEnabled(s.values)),
  useHome: (m) => useStore((s) => s.machines[m]?.info?.home),
  directory: (m, terminal) => terms.directory(m, terminal),
  openFile: (m, terminal, path, line, col) => void actions.openPath(m, path, { line, col, from: terminal }),
  isCycleKey: (e) => isCommandKey(e, PREVIEW_CYCLE_COMMAND),
  switchToChat: {
    useEnabled: () => useSettings((s) => s.values['plugins.chat.enabled']?.value !== false),
    target: activeChatTarget,
    run: (m, terminal, target) => switchActiveCliToChat(m, terminal, target as { kind: string; session: string }),
  },
});
