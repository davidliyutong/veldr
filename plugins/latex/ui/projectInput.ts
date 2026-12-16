import type { EditorProject, EditorSnapshot, FileEditorApi } from '@host/services';

/** Capture an existing model or bind a later one to the bytes read for
 * this operation. The caller's signal owns each subscription until the result expires. */
export async function projectText(
  snapshot: EditorSnapshot,
  editor: FileEditorApi,
  name: string,
  signal: AbortSignal,
  stale: () => void,
  read: () => Promise<{ text: string; watch?: () => () => void }>,
  project?: EditorProject,
) {
  const own = (release: () => void) => {
    // EventTarget deduplicates identical callbacks. One cleanup function
    // may back multiple subscriptions and must run once for each.
    if (signal.aborted) release();
    else signal.addEventListener('abort', () => release(), { once: true });
  };
  const valid = () => {
    if (!editor.currentVersion(snapshot, project)) stale();
    signal.throwIfAborted();
  };
  valid();
  const input = editor.projectInput(snapshot, name, project);
  if (input) {
    own(input.subscribe(stale));
    if (!input.valid()) stale();
    valid();
    return input.text;
  }
  const base = project ? (project.root === '/' ? '/' : project.root + '/') : snapshot.path.slice(0, snapshot.path.lastIndexOf('/') + 1);
  if (base + name === snapshot.path) return snapshot.text;
  // Bind before requesting the disk copy: another pane can create the
  // model while that request is pending. Observe its first revision,
  // even if an edit followed by Undo would restore the same bytes.
  let opened: string | undefined;
  let disk: string | undefined;
  own(
    editor.onProjectInput(
      snapshot,
      name,
      (late) => {
        if (signal.aborted) return;
        if (!late.valid() || (disk !== undefined && late.text !== disk)) {
          stale();
          return;
        }
        if (disk === undefined) opened = late.text;
        own(late.subscribe(stale));
        if (!late.valid()) stale();
      },
      project,
    ),
  );
  valid();
  const file = await read();
  disk = file.text;
  valid();
  if (opened !== undefined && opened !== disk) stale();
  opened = undefined;
  valid();
  if (file.watch) own(file.watch());
  valid();
  return disk;
}
