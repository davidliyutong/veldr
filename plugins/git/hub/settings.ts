// The Git feature's settings (its page in Settings › Plugins), which the
// web UI reads (plugins/git/ui, renderer/src/eol.ts).
import { bool, defineModule, enumOf, int } from '../../../backend/kernel/config/settings/index.ts';

const section = 'git';

export const settings = defineModule({
  sections: [{ id: section, order: 62, domain: 'plugins', plugin: 'git' }],
  settings: {
    /** What editors and diffs do with a file whose lines end in more than
     * one way (LF and CRLF): keep each line's ending, unify them, or open
     * the file read-only. */
    'git.mixedLineEndings': enumOf(['keep', 'unify', 'readOnly'], { owner: 'ui', default: 'keep', section, order: 10 }),
    /** Source Control's changes as a list or a tree. */
    'git.changesView': enumOf(['list', 'tree'], { owner: 'ui', default: 'list', section, order: 20 }),
    /** Untracked files among the changes or in a group of their own. */
    'git.untrackedChanges': enumOf(['mixed', 'separate'], { owner: 'ui', default: 'mixed', section, order: 21 }),
    /** Diffs collapse the lines that did not change (Monaco's
     * hideUnchangedRegions); the diff's toolbar sets it. */
    'git.diffCollapseUnchanged': bool({ owner: 'ui', default: true, section, order: 22 }),
    /** Diffs inline rather than side by side; the diff's toolbar sets it. */
    'git.diffInline': bool({ owner: 'ui', default: false, section, order: 23 }),
    /** Diffs wrap long lines at the viewport width (Monaco's diffWordWrap);
     * the diff's toolbar or Alt+Z sets it. */
    'git.diffWordWrap': bool({ owner: 'ui', default: false, section, order: 24 }),
    /** Minutes between fetches of every remote while the panel shows a
     * repository (0: never). */
    'git.autoFetch': int({ owner: 'ui', default: 0, min: 0, max: 240, section, order: 30 }),
    /** Ask before pulling, pushing or synchronizing. */
    'git.confirmSync': bool({ owner: 'ui', default: false, section, order: 31 }),
    /** Ask before a commit with nothing staged stages every change first. */
    'git.confirmCommitAll': bool({ owner: 'ui', default: true, section, order: 32 }),
    /** The commits a page of the graph pane reads (the machine's pages are
     * at most 1000). */
    'git.graphPageSize': int({ owner: 'ui', default: 300, min: 50, max: 1000, step: 50, section, order: 40, advanced: true }),
  },
});
