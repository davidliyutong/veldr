// Project Search (docs/features/41-project-search.md): a panel of the
// right sidebar that searches the contents of the files below a folder of
// the shown machine, as VS Code's search view, and opens a match at its
// line. The hub's side is plugins/search, the machine's
// plugins/search/machine/index.ts.
import type { PluginDef } from '@host/contributions';
import { manifestBase } from '@host/manifest';
import { SearchService } from '@host/services';
import { showPanel } from '@host/panelPanes';
import { searchManifest } from './manifest';
import { SearchPanel } from './SearchPanel';
import { bindSearch, setSearch } from './state';

export const searchPlugin: PluginDef = {
  ...manifestBase(searchManifest),
  activate(ctx) {
    bindSearch(ctx);
    ctx.services.provide(SearchService, {
      findInFolder(m, dir) {
        if (ctx.signal.aborted) return;
        setSearch({ scope: { m, dir }, cursor: undefined });
        showPanel('search');
      },
    });
  },
  panels: [{ ...searchManifest.panels[0], component: SearchPanel }],
};
