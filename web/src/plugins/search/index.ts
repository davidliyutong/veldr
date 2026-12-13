// Project Search (docs/features/41-project-search.md): a panel of the
// right sidebar that searches the contents of the files below a folder of
// the shown machine, as VS Code's search view, and opens a match at its
// line. The hub's side is backend/features/search, the machine's
// backend/features/search/machine.ts.
import type { PluginDef } from '../api';
import { manifestBase, manifestSettings } from '../lazy';
import { SearchService } from '../platform';
import { showPanel } from '../../workbench/panelPanes';
import { searchManifest } from './manifest';
import { SearchPanel } from './SearchPanel';
import { setSearch } from './state';

export const searchPlugin: PluginDef = {
  ...manifestBase(searchManifest),
  settings: manifestSettings(searchManifest.settings),
  activate(ctx) {
    ctx.services.provide(SearchService, {
      findInFolder(m, dir) {
        setSearch({ scope: { m, dir }, cursor: undefined });
        showPanel('search');
      },
    });
  },
  panels: [{ ...searchManifest.panels[0], component: SearchPanel }],
};
