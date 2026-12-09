// Project Search (docs/features/41-project-search.md): a panel of the
// right sidebar that searches the contents of the files below a folder of
// the shown machine, as VS Code's search view, and opens a match at its
// line. The hub's side is backend/features/search, the machine's
// backend/features/search/machine.ts.
import { TextSearch } from 'lucide-react';
import type { PluginDef } from '../api';
import { SearchService } from '../platform';
import { showPanel } from '../../panelPanes';
import { SearchPanel } from './SearchPanel';
import { setSearch } from './state';

export const searchPlugin: PluginDef = {
  id: 'search',
  title: 'search.title',
  description: 'search.description',
  icon: TextSearch,
  settings: { section: 'search' },
  activationEvents: ['onService:search'],
  activate(ctx) {
    ctx.services.provide(SearchService, {
      findInFolder(m, dir) {
        setSearch({ scope: { m, dir }, cursor: undefined });
        showPanel('search');
      },
    });
  },
  panels: [{ id: 'search', title: 'search.title', icon: TextSearch, component: SearchPanel, command: 'view.panel.search' }],
};
