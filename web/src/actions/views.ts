// Editor, file preview, plugin view, and VS Code pane opening actions.

import * as L from '../term/layout';
import { ensurePluginLoaded, isPluginOn } from '../plugins/registry';
import type { OpenFile } from '../term/protocol';
import { terms } from '../state/terms';
import { useStore } from '../state/store';
import { unsavedPanes } from '../state/panes';
import { settingValue } from '../settings';
import { mediaExt } from '../terminal/links';
import { bridge, hasFrame, type BridgeCommand } from '../lib/bridge';
import { reloadFrame, setStopped } from '../codeFrames';
import { confirmDialog } from '../dialog';
import { t } from '../i18n';
import { codeText, failureCode, jsonBody, request } from '../lib/api';
import { dirname, focusDom, openBeside, originOf, paneDirectory, report, whenLoaded } from './context';

let lastReveal = 0;
/** A strictly increasing reveal token so repeated jumps to the same line trigger again. */
const nextReveal = () => (lastReveal = Math.max(Date.now(), lastReveal + 1));

/** Shows a VS Code pane (and its machine) and gives it the keyboard; runs
 * cmd there. fresh: the pane was just opened. Asking for VS Code starts it
 * again on a machine whose code-server was stopped from this page. */
async function showCode(m: string, key: string, view: { id: string; folder: string }, fresh: boolean, cmd?: BridgeCommand) {
  setStopped(m, false);
  useStore.getState().selectMachine(m);
  terms.mutate(m, (l) => L.focusPane(l, key));
  focusDom(m, key);
  if (cmd) await bridge.command(m, view.id, view.folder, cmd, fresh).catch(report);
}

/** A VS Code window in a split beside from: the VS Code pane of that tab for
 * folder, else a new one; then cmd there (diff, Git Graph). */
async function codeBeside(m: string, folder: string | undefined, from: string | undefined, cmd: BridgeCommand) {
  await whenLoaded(m);
  const layout = terms.layout(m)!;
  const o = originOf(m, layout, from);
  const f = L.normFolder(folder ?? o.ws?.cwd ?? '');
  const found = o.ws ? L.codeViews(o.ws).find((v) => v.tab === o.tab && L.normFolder(v.view.folder) === f) : undefined;
  if (found) return showCode(m, found.key, found.view, !hasFrame(m, found.view.id), cmd);
  const view = { id: L.newId(), folder: f };
  openBeside(m, { code: view }, o.ws, o.from);
  await showCode(m, L.codeKey(view.id), view, true, cmd);
}

export interface ViewActionDeps {
  openEditor(
    m: string,
    path: string,
    o?: {
      preview?: boolean;
      side?: boolean;
      line?: number;
      col?: number;
      endLine?: number;
      endCol?: number;
      from?: string;
      focus?: boolean;
      workspace?: string;
      select?: boolean;
    },
  ): Promise<string>;
  openPath(
    m: string,
    path: string,
    o?: { line?: number; col?: number; endLine?: number; endCol?: number; from?: string; side?: boolean },
  ): Promise<unknown>;
  openInCode(m: string, path: string, line?: number, col?: number, from?: string): Promise<void>;
  openPreview(m: string, path: string, from?: string): Promise<void>;
  openView(
    m: string,
    view: { plugin: string; kind: string } & Record<string, unknown>,
    opts?: {
      from?: string;
      reuse?: (v: L.PluginView) => boolean;
      tab?: boolean;
      focus?: boolean;
      id?: string;
      workspace?: string;
      select?: boolean;
    },
  ): Promise<string>;
}

export function createViewActions(self: ViewActionDeps) {
  return {
    /** Opens a file in the File Explorer plugin's editor/preview pane: in a tab
     * of the workspace by default (or split beside from with side, reusing
     * only from's tab's editors), reusing an existing editor for the same path
     * or an unedited preview editor. workspace and select as openView's. */
    async openEditor(
      m: string,
      path: string,
      o: {
        preview?: boolean;
        side?: boolean;
        line?: number;
        col?: number;
        endLine?: number;
        endCol?: number;
        from?: string;
        focus?: boolean;
        workspace?: string;
        select?: boolean;
      } = {},
    ) {
      await whenLoaded(m);
      const preview = !!o.preview;
      const hasLine = typeof o.line === 'number' && o.line > 0;
      const endLine = hasLine && typeof o.endLine === 'number' && o.endLine >= o.line! ? o.endLine : undefined;
      const endCol = endLine !== undefined && typeof o.endCol === 'number' && o.endCol > 0 ? o.endCol : undefined;
      const at = hasLine
        ? {
            line: o.line,
            col: o.col && o.col > 0 ? o.col : 1,
            endLine,
            endCol,
            reveal: nextReveal(),
          }
        : { line: undefined, col: undefined, endLine: undefined, endCol: undefined, reveal: undefined };
      const view = { plugin: 'files', kind: 'editor', path, ...at };
      const tab = !o.side;
      const layout = terms.layout(m);
      const target = o.workspace ? layout?.workspaces.find((w) => w.id === o.workspace) : undefined;
      const ws = target ?? (layout ? originOf(m, layout, o.from).ws : undefined);
      const openEditors = ws ? L.pluginViews(ws, 'files', 'editor').map((v) => v.view) : [];
      const place = { tab, from: o.from, focus: o.focus, workspace: target?.id, select: o.select };
      if (openEditors.some((v) => v.path === path))
        return self.openView(m, preview ? view : { ...view, preview: false }, { reuse: (v) => v.path === path, ...place });
      const replaceable = (v: L.PluginView) => preview && v.preview === true && !unsavedPanes(m, [L.viewKey(v.id)]).length;
      return self.openView(m, { ...view, preview }, { reuse: replaceable, ...place });
    },

    /** Opens a path found in a pane (from; the focused pane by default). A
     * folder (with the File Explorer plugin on, which tells by asking the
     * machine) is shown expanded in the explorer's tree. A file, by default
     * (files.openLinks = 'editor'), in the File Explorer plugin's preview
     * editor (at line/col/endLine/endCol when given): in a tab of the
     * workspace, or with side split beside from, where the next link's
     * preview replaces it. When files.openLinks is 'vscode' (or the files
     * plugin is off) non-media files open in VS Code when its plugin is on,
     * falling back to Quick Look (openPreview). */
    async openPath(
      m: string,
      path: string,
      o: { line?: number; col?: number; endLine?: number; endCol?: number; from?: string; side?: boolean } = {},
    ) {
      const { line, col, from } = o;
      if (isPluginOn('files') && line === undefined) {
        const files = await ensurePluginLoaded('files');
        if (await files?.openFolder?.(m, path)) return;
      }
      const editor = () => self.openEditor(m, path, { preview: true, side: o.side, line, col, endLine: o.endLine, endCol: o.endCol, from });
      const preferCode = settingValue('files.openLinks') === 'vscode';
      if (preferCode) {
        if (!mediaExt.test(path) && isPluginOn('vscode')) return self.openInCode(m, path, line, col, from);
        if (isPluginOn('files')) return editor();
        return self.openPreview(m, path, from);
      }
      if (isPluginOn('files')) return editor();
      // Without the files plugin (or VS Code), Quick Look shows text as well.
      if (mediaExt.test(path) || !isPluginOn('vscode')) return self.openPreview(m, path, from);
      return self.openInCode(m, path, line, col, from);
    },

    /** Shows what `<slug> open` in machine m's terminal asked for (the hub's
     * `open`, sent to the window that typed into the terminal last): each
     * folder revealed in the File Explorer, each file in an editor to keep in
     * the terminal's workspace (at its line and column), as the explorer
     * opens one; without the File Explorer plugin as a path in a terminal
     * opens (openPath). The editor reads the file with this window's access. */
    async openFromTerminal(m: string, terminal: string, files: readonly OpenFile[]) {
      if (!useStore.getState().machines[m]) return;
      await whenLoaded(m);
      const layout = terms.layout(m);
      const from = layout && L.locate(layout, terminal) ? terminal : undefined;
      if (typeof document !== 'undefined' && !document.hasFocus()) window.focus();
      for (const f of files) {
        try {
          if (!isPluginOn('files')) await self.openPath(m, f.path, { line: f.line, col: f.col, from });
          else if (f.dir) await (await ensurePluginLoaded('files'))?.openFolder?.(m, f.path);
          else await self.openEditor(m, f.path, { line: f.line, col: f.col, from });
        } catch {
          // the pane, or its absence, says what went wrong
        }
      }
    },

    /** Opens a file in VS Code at the line, as openPath does for files that
     * are not media; media too (a preview's Open in VS Code). */
    async openInCode(m: string, path: string, line?: number, col?: number, from?: string) {
      await whenLoaded(m);
      const layout = terms.layout(m)!;
      const o = originOf(m, layout, from);
      const cmd: BridgeCommand = { cmd: 'openFile', path, line, col };
      const views = o.ws ? L.codeViews(o.ws) : [];
      const holds = (v: (typeof views)[number]) => L.folderHolds(v.view.folder, path);
      const found = views.find((v) => v.tab === o.tab && holds(v)) ?? views.find(holds) ?? views.find((v) => v.tab === o.tab) ?? views[0];
      if (found) return showCode(m, found.key, found.view, !hasFrame(m, found.view.id), cmd);
      const near = [paneDirectory(m, o.from ? L.findLeaf(layout, o.from) : null), o.ws?.cwd].find((d) => d && L.folderHolds(d, path));
      const view = { id: L.newId(), folder: L.normFolder(near ?? dirname(path)) };
      openBeside(m, { code: view }, o.ws, o.from);
      await showCode(m, L.codeKey(view.id), view, true, cmd);
    },

    /** Shows a file or directory in a preview pane of from's workspace (from:
     * the focused pane by default), the one of from's tab first; else in a new
     * one split beside from. */
    async openPreview(m: string, path: string, from?: string) {
      await whenLoaded(m);
      const layout = terms.layout(m)!;
      const o = originOf(m, layout, from);
      const views = o.ws ? L.previewViews(o.ws) : [];
      const found = views.find((v) => v.tab === o.tab) ?? views[0];
      useStore.getState().selectMachine(m);
      if (found) {
        terms.mutate(m, (l) => L.focusPane(L.setPreviewPath(l, found.key, path), found.key));
        focusDom(m, found.key);
        return;
      }
      const id = L.newId();
      openBeside(m, { preview: { id, path } }, o.ws, o.from);
      focusDom(m, L.previewKey(id));
    },

    /** Shows a plugin's pane in from's workspace (from: the focused pane by
     * default): one of its kind that reuse accepts gets fields, the one of
     * from's tab first, then (for a pane opened as a tab) any of the
     * workspace's; else a new one opens, in a tab of its own (tab: editors,
     * diffs, graphs, as terminals and VS Code open) or split beside from.
     * workspace names the workspace instead of from's (where the layout
     * has it); select false opens it behind, changing nothing shown (no
     * machine, tab or focus; a pane it reuses gets fields where it is).
     * Returns its key. */
    async openView(
      m: string,
      view: { plugin: string; kind: string } & Record<string, unknown>,
      opts: {
        from?: string;
        reuse?: (v: L.PluginView) => boolean;
        tab?: boolean;
        focus?: boolean;
        id?: string;
        workspace?: string;
        select?: boolean;
      } = {},
    ) {
      await whenLoaded(m);
      const layout = terms.layout(m)!;
      const select = opts.select !== false;
      const target = opts.workspace ? layout.workspaces.find((w) => w.id === opts.workspace) : undefined;
      const o = target ? { ws: target, tab: target.selected, from: undefined } : originOf(m, layout, opts.from);
      if (select) useStore.getState().selectMachine(m);
      const views = o.ws ? L.pluginViews(o.ws, view.plugin, view.kind).filter((v) => opts.reuse?.(v.view)) : [];
      // A pane beside from is reused in from's tab only: one in another tab
      // would take the view away from from.
      const found = views.find((v) => v.tab === o.tab) ?? (opts.tab ? views[0] : undefined);
      if (found) {
        if (!select) {
          terms.mutate(m, (l) => L.setViewFields(l, found.key, view));
          return found.key;
        }
        terms.mutate(m, (l) => L.focusPane(L.setViewFields(l, found.key, view), found.key));
        if (opts.focus !== false) focusDom(m, found.key);
        return found.key;
      }
      const id = opts.id || L.newId();
      if (opts.tab || !select) terms.mutate(m, (l) => L.openPane(l, { view: { ...view, id } }, o.ws?.id, select));
      else openBeside(m, { view: { ...view, id } }, o.ws, o.from);
      if (select && opts.focus !== false) focusDom(m, L.viewKey(id));
      return L.viewKey(id);
    },

    /** Opens VS Code for a folder (the workspace's by default) as a new tab of
     * the selected workspace, or selects the VS Code pane that workspace has
     * for the folder. */
    async openCode(m: string, folder?: string) {
      await whenLoaded(m);
      const layout = terms.layout(m)!;
      const ws = L.selectedWorkspace(layout);
      const home = useStore.getState().machines[m]?.info?.home ?? '';
      const f = L.normFolder(folder ?? (ws?.cwd || home));
      const found = ws && L.codeViews(ws).find((v) => L.normFolder(v.view.folder) === f);
      if (found) return showCode(m, found.key, found.view, false);
      const view = { id: L.newId(), folder: f };
      terms.mutate(m, (l) => L.openPane(l, { code: view }, ws?.id));
      await showCode(m, L.codeKey(view.id), view, true);
    },

    /** Shows a folder's changes (VS Code's multi-file diff) beside a pane. */
    openDiff(m: string, folder?: string, from?: string) {
      return codeBeside(m, folder, from, { cmd: 'openDiff', repo: folder });
    },

    /** Opens Git Graph of a folder's repository beside a pane. */
    openGitGraph(m: string, folder?: string, from?: string) {
      return codeBeside(m, folder, from, { cmd: 'gitGraph', repo: folder });
    },

    /** Loads a VS Code pane's window again. */
    reloadCode(m: string, id: string) {
      reloadFrame(m, id);
    },

    /** Stops a machine's code-server after asking, which frees its memory
     * there: it serves every window's and every client's VS Code panes of
     * the machine, so the question names those open here and says so. This
     * page's panes offer to start it again. A stop the hub refused is said
     * and changes nothing here. */
    async stopCode(m: string) {
      const machine = useStore.getState().machines[m]?.label ?? m;
      const layout = terms.layout(m);
      const panes = (layout?.workspaces ?? []).flatMap((w) => w.tabs.flatMap((tab) => L.leavesOf(tab.root))).filter(L.isCodeLeaf).length;
      const ok = await confirmDialog({
        title: t('code.stopTitle', { machine }),
        message: t(panes === 1 ? 'code.stopBodyOne' : 'code.stopBody', { n: panes }),
        confirm: t('code.stopConfirm'),
        danger: true,
      });
      if (!ok) return;
      try {
        const res = await request(`/api/m/${encodeURIComponent(m)}/code/stop`, { method: 'POST' });
        if (!res.ok) throw new Error(t('code.stopFailed', { machine, error: codeText(failureCode(res, await jsonBody(res))) }));
        setStopped(m, true);
        useStore.getState().toast(t('code.stopDone', { machine }));
      } catch (e) {
        report(e);
      }
    },
  };
}
