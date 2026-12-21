// Install host bindings once, before mounting any shared session views.
import { lazy } from 'react';
import { FileExplorerService, FileOpenerService, serviceRegistry } from '../plugin-host/platform';
import { actions } from '../actions';
import { PaneFindBar } from '../workbench/FindBar';
import { MachineImage } from '../components/MachineImage';
import { PREVIEW_CYCLE_COMMAND } from '@workspace/session-views/terminalPreview/cycle';
import { setTerminalPreviewHost } from '@workspace/session-views/terminalPreview/host';
import { openMenu } from '@workspace/ui/contextMenu';
import { setConversationHost } from '@workspace/session-views/conversation/host';
import { minimapEnabled } from '../conversation/settings';
import { transcriptContextMenu } from '../commands/transcriptMenu';
import { useFindTarget } from '../workbench/findTarget';
import { isCommandKey } from '../commands/keymap';
import { setMarkdownHost } from '@workspace/session-views/markdown/host';
import { surfaceMenu } from '../commands/menus';
import { pluginMenuEntries, useActivePlugins } from '../plugin-host/registry';
import { getPrefs } from '../core/prefs';
import { pointAnchor } from '../actions/selectionActions';
import { useSettings } from '../core/settings';
import { useStore } from '../state/store';
import { terms, useTerms } from '../state/terms';
import { openLink, openWebLink } from '../terminal/openLink';
import { setVtHost } from '@workspace/terminal/vt/host';

import { recordToolLayout } from '../platform/diagnosticEvidence';

setConversationHost({
  recordToolLayout,
  FilePicker: lazy(() => import('../components/FilePicker').then((m) => ({ default: m.FilePicker }))),
  transcriptMenu: transcriptContextMenu,
  useFindTarget,
  FindBar: PaneFindBar,
  openSettings: (target) => useStore.getState().openSettings(target),
});

setMarkdownHost({
  explorerEntries(base, path) {
    const provider = serviceRegistry.peek(FileExplorerService) ?? serviceRegistry.peek(FileOpenerService);
    return provider?.fileMenuEntries?.(base.m, [path], { root: base.dir, omitOpen: true }) ?? [];
  },
  pathMenuEntries: (base, target) =>
    base?.m ? pluginMenuEntries({ kind: 'file', m: base.m, path: target.path }, { line: target.line, col: target.col }) : [],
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

import { answer, jsonInit, request } from '../lib/api';
import type { CandidatesAnswer } from '@workspace/session-views/terminalPreview/sessionChoice';

const agentRoute = (m: string) => `/api/m/${encodeURIComponent(m)}/p/agents`;
setTerminalPreviewHost({
  candidates: async (m, terminal, signal) =>
    answer<CandidatesAnswer>(
      await request(`${agentRoute(m)}/candidates?${new URLSearchParams({ terminal })}`, { cache: 'no-store', signal }),
    ),
  choose: async (m, terminal, session, generation) =>
    answer<{ ok: boolean; code?: string }>(await request(`${agentRoute(m)}/choose`, jsonInit('POST', { terminal, session, generation }))),
  useRecord: (m, terminal) => useTerms((s) => s.machines[m]?.terminals[terminal]),
  record: (m, terminal) => useTerms.getState().machines[m]?.terminals[terminal],
  useEnabled: () => useActivePlugins().some((p) => p.terminalPreview),
  useMinimap: () => useSettings((s) => minimapEnabled(s.values)),
  useHome: (m) => useStore((s) => s.machines[m]?.info?.home),
  directory: (m, terminal) => terms.directory(m, terminal),
  openFile: (m, terminal, path, line, col) => void actions.openPath(m, path, { line, col, from: terminal }),
  isCycleKey: (e) => isCommandKey(e, PREVIEW_CYCLE_COMMAND),
});
