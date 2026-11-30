// Cycle-free leaf registry for Monaco editor lifecycle hooks (used by the AI
// plugin to attach selection context-menu actions and inline completion
// providers without monaco.ts importing any plugin).
import type * as MonacoNs from 'monaco-editor';

export type MonacoSurface = 'file' | 'diff-left' | 'diff-right' | 'scratch';

export interface MonacoEditorMount {
  monaco: typeof MonacoNs;
  editor: MonacoNs.editor.IStandaloneCodeEditor;
  surface: MonacoSurface;
}

export type MonacoEditorHook = (mount: MonacoEditorMount) => (() => void) | void;

const hooks = new Set<MonacoEditorHook>();
const mounted = new Set<{ mount: MonacoEditorMount; cleanups: Map<MonacoEditorHook, () => void> }>();

/** Registers a hook invoked for every live and future Monaco code editor;
 * returns an unregister function that runs all per-editor cleanups. */
export function registerMonacoEditorHook(hook: MonacoEditorHook): () => void {
  hooks.add(hook);
  for (const entry of mounted) {
    const cleanup = hook(entry.mount);
    if (cleanup) entry.cleanups.set(hook, cleanup);
  }
  return () => {
    hooks.delete(hook);
    for (const entry of mounted) {
      entry.cleanups.get(hook)?.();
      entry.cleanups.delete(hook);
    }
  };
}

/** Called by monaco.ts when an editor (or diff sub-editor) is created. */
export function notifyMonacoEditorCreated(mount: MonacoEditorMount): void {
  const entry = { mount, cleanups: new Map<MonacoEditorHook, () => void>() };
  mounted.add(entry);
  for (const hook of hooks) {
    const cleanup = hook(mount);
    if (cleanup) entry.cleanups.set(hook, cleanup);
  }
  mount.editor.onDidDispose(() => {
    for (const cleanup of entry.cleanups.values()) cleanup();
    entry.cleanups.clear();
    mounted.delete(entry);
  });
}
