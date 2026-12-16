// Project Search's settings (its page in Settings › Plugins), which the
// web UI reads (plugins/search/ui).
import { bool, defineModule } from '../../../backend/kernel/config/settings/index.ts';

const section = 'search';

export const settings = defineModule({
  sections: [{ id: section, order: 63, domain: 'plugins', plugin: 'search' }],
  settings: {
    /** Respect ignore files (.gitignore, .ignore, .rgignore) and skip default
     * ignored folders such as node_modules; the panel's button overrides it
     * for the current session. */
    'search.respectIgnoreFiles': bool({ owner: 'ui', scope: 'app', default: true, section, order: 10 }),
  },
});
