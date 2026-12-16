// The explorer's settings (its page in Settings › Plugins), which the web
// UI reads.
import { bool, defineModule, enumOf, stringList } from '../../../backend/kernel/config/settings/index.ts';

import { DEFAULT_EXCLUDE, excludeProblem } from './contract.ts';
export { DEFAULT_EXCLUDE, excludeProblem, wellFormed } from './contract.ts';

const section = 'files';

export const settings = defineModule({
  sections: [{ id: section, order: 61, domain: 'plugins', plugin: 'files' }],
  settings: {
    /** Names starting with a dot are shown, in browsers that did not choose
     * with the panel's eye button. */
    'files.showHidden': bool({ owner: 'ui', default: false, section, order: 10 }),
    /** Patterns of names the tree never shows. */
    'files.exclude': stringList({
      owner: 'ui',
      default: DEFAULT_EXCLUDE,
      options: [...DEFAULT_EXCLUDE, 'node_modules', '__pycache__', '*.pyc', '.venv'],
      section,
      order: 20,
      check: excludeProblem,
    }),
    /** How a folder's entries are ordered. */
    'files.sortOrder': enumOf(['default', 'mixed', 'filesFirst', 'type', 'modified'], {
      owner: 'ui',
      default: 'default',
      section,
      order: 30,
    }),
    /** The root follows the focused pane, in browsers that did not choose
     * with the panel's crosshair. */
    'files.followFocus': bool({ owner: 'ui', default: true, section, order: 40 }),
    /** Move to Trash asks first. */
    'files.confirmTrash': bool({ owner: 'ui', default: false, section, order: 50 }),
    /** Where Cmd/Ctrl+click on a file path in a terminal opens it by default:
     * the explorer's preview editor ('editor') or VS Code ('vscode'). */
    'files.openLinks': enumOf(['editor', 'vscode'], { owner: 'ui', default: 'editor', section, order: 60 }),
    /** Wrap long lines in the file explorer's text editor by default. */
    'files.wordWrap': bool({ owner: 'ui', default: false, section, order: 70 }),
    'files.markdownPreview': bool({ owner: 'ui', default: true, section, order: 80 }),
  },
});
