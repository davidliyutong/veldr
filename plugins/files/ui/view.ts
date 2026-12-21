// The file explorer's panes' leaves: {view: {id, plugin: 'files', kind:
// 'editor', path, preview?}} for a file's editor (EditorPane.tsx) and {...,
// kind: 'compare', left, right} for two files compared (ComparePane.tsx). No
// imports: light enough for the plugin's lazy shell (plugins/index.ts) and
// App.tsx.

/** The plugin's id, and the kinds of its panes. */
export const FILES_PLUGIN = 'files';
/** The explorer's panel (its id, and the key of each instance's scope). */
export const FILES_PANEL = 'files';
export const EDITOR_VIEW = 'editor';
/** Two files of one machine compared, {left, right} (ComparePane.tsx). */
export const COMPARE_VIEW = 'compare';

/** A compare pane's title: the files' names, left ↔ right. */
export function compareTitle(v: Record<string, unknown>): string {
  const name = (p: unknown) => (typeof p === 'string' ? p.slice(p.lastIndexOf('/') + 1) : '');
  return `${name(v.left)} ↔ ${name(v.right)}`;
}

/** File activation and companion selection use the same suffix rules. */
export function editorExtension(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  return /^[a-z0-9]+$/.test(ext) ? ext : '';
}
