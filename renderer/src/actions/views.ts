import { documentOf, documentGuard } from '../state/panes';
import { commandWindow } from '@workspace/ui/window';
// File preview, plugin view, and unified path opening actions.

import * as L from '../core/layout';
import { CodeEditorService, FileOpenerService, serviceRegistry } from '../plugin-host/platform';
import type { OpenFile } from '@workspace/terminal/protocol';
import { terms } from '../state/terms';
import { useStore } from '../state/store';
import { settingValue } from '../core/settings';
import { mediaExt } from '@workspace/terminal/links';
import { capturePlacement, focusDom, openBeside, originOf, whenLoaded } from './context';

/** Reinstalling the same file service still retires its previous actions. */
export function captureFileOpener(valid: () => boolean) {
  const binding = serviceRegistry.binding(FileOpenerService);
  return { opener: binding?.impl, current: () => valid() && serviceRegistry.binding(FileOpenerService) === binding };
}

export interface ViewActionDeps {
  openPath(
    m: string,
    path: string,
    o?: { line?: number; col?: number; endLine?: number; endCol?: number; from?: string; side?: boolean },
  ): Promise<unknown>;
  openPreview(m: string, path: string, from?: string): Promise<void>;
  openWorkspace(m: string, dir: string): Promise<void>;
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
    /** Opens a path found in a pane (from; the focused pane by default). A
     * folder (with FileOpenerService present, which checks via lightweight stat)
     * is shown expanded in the explorer's tree. A file opens by default in the
     * File Explorer plugin's preview editor (frame-0 synchronous layout
     * mutation via FileOpenerService), or in VS Code (via CodeEditorService)
     * when files.openLinks is 'vscode' (or FileOpenerService is absent), falling
     * back to Quick Look (openPreview). */
    async openPath(
      m: string,
      path: string,
      o: { line?: number; col?: number; endLine?: number; endCol?: number; from?: string; side?: boolean } = {},
    ) {
      const { line, col, from } = o;
      const { opener, current } = captureFileOpener(capturePlacement(m, from));
      if (!current()) return;
      if (opener && line === undefined) {
        if ((await opener.openFolder(m, path, current)) || !current()) return;
      }
      const openInCode = async () => {
        const code = serviceRegistry.binding(CodeEditorService) ?? (await serviceRegistry.resolveBinding(CodeEditorService));
        if (!current() || serviceRegistry.binding(CodeEditorService) !== code) return true;
        if (!code) return false;
        await code.impl.openFile(m, path, { line, col, from });
        return true;
      };
      const editor = () =>
        opener!.openEditor(m, path, { preview: true, side: o.side, line, col, endLine: o.endLine, endCol: o.endCol, from });
      if (settingValue('files.openLinks') === 'vscode') {
        if (!mediaExt.test(path) && ((await openInCode()) || !current())) return;
        if (opener) return editor();
        return self.openPreview(m, path, from);
      }
      if (opener) return editor();
      if (!mediaExt.test(path) && ((await openInCode()) || !current())) return;
      return self.openPreview(m, path, from);
    },

    /** Shows what `<slug> open` in machine m's terminal asked for (the hub's
     * `open`, sent to the window that typed into the terminal last): each
     * file in an editor to keep in the terminal's workspace (at its line and
     * column), as the explorer opens one, then each folder as a workspace
     * (openWorkspace), the last one shown; without FileOpenerService as a path in a terminal opens
     * (openPath). The editor reads the file with this window's access. */
    async openFromTerminal(m: string, terminal: string, files: readonly OpenFile[]) {
      if (!useStore.getState().machines[m]) return;
      const read = await whenLoaded(m);
      const layout = read();
      if (!layout) return;
      const from = L.locate(layout, terminal) ? terminal : undefined;
      if (typeof commandWindow()?.document !== 'undefined' && !commandWindow()?.document.hasFocus()) commandWindow().focus();
      const { opener, current } = captureFileOpener(() => {
        const active = read();
        return !!active && (!from || !!L.locate(active, from));
      });
      for (const f of [...files.filter((x) => !x.dir), ...files.filter((x) => x.dir)]) {
        if (!current()) return;
        try {
          if (f.dir) await self.openWorkspace(m, f.path);
          else if (!opener) await self.openPath(m, f.path, { line: f.line, col: f.col, from });
          else await opener.openEditor(m, f.path, { line: f.line, col: f.col, from });
        } catch {
          // the pane, or its absence, says what went wrong
        }
      }
    },

    /** Shows a file or directory in a preview pane of from's workspace (from:
     * the focused pane by default), the one of from's tab first; else in a new
     * one split beside from. */
    async openPreview(m: string, path: string, from?: string) {
      const read = await whenLoaded(m, undefined, from);
      const layout = read();
      if (!layout) return;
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
      const layout = terms.layoutSynced(m) ? terms.layout(m) : (await whenLoaded(m))();
      if (!layout) return '';
      const select = opts.select !== false;
      const target = opts.workspace ? layout.workspaces.find((w) => w.id === opts.workspace) : undefined;
      const o = target ? { ws: target, tab: target.selected, from: undefined } : originOf(m, layout, opts.from);
      if (select) useStore.getState().selectMachine(m);
      const wanted = documentOf(m, { ...view, id: '' });
      if (wanted && documentGuard(wanted)) view = { ...view, preview: false };
      const shown = terms.presented(m);
      const views = o.ws
        ? L.pluginViews(o.ws, view.plugin, view.kind).filter(({ key, view: old }) => {
            const visible = shown && L.findLeaf(shown, key);
            if (!visible || !L.isPluginLeaf(visible) || visible.view !== old || !opts.reuse?.(old)) return false;
            const prior = documentOf(m, old);
            return !prior || prior === wanted || (old.preview === true && !documentGuard(prior));
          })
        : [];
      // A pane beside from is reused in from's tab only: one in another tab
      // would take the view away from from.
      const found = views.find((v) => v.tab === o.tab) ?? (opts.tab ? views[0] : undefined);
      if (found) {
        if (found.view.preview !== true && view.preview === true) view = { ...view, preview: false };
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
  };
}
