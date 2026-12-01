// The file explorer's panes' leaves: {view: {id, plugin: 'files', kind:
// 'editor', path, preview?}} for a file's editor (EditorPane.tsx), {...,
// kind: 'scratch'} for a scratchpad (scratch.ts). No imports: light enough
// for the plugin's lazy shell (plugins/index.ts) and App.tsx.

/** The plugin's id, and the kinds of its panes. */
export const FILES_PLUGIN = 'files';
export const EDITOR_VIEW = 'editor';
/** A scratchpad's pane, which the new-tab menu's item of that id opens. */
export const SCRATCH_KIND = 'scratch';

/** The storage key of the scratchpads' texts (scratch.ts; App.tsx follows
 * them from the start when there are any). */
export const SCRATCH_STORAGE = 'scratch';
