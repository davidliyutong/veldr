// Cycle-free leaf registry for Monaco editor lifecycle hooks (used by the AI
// plugin to attach selection context-menu actions and inline completion
// providers without monaco.ts importing any plugin).
import { DisposableStore } from '../plugin-host/platform/disposable';
import type * as MonacoNs from 'monaco-editor';

export type MonacoSurface = 'file' | 'diff-left' | 'diff-right' | 'scratch';

export interface MonacoEditorMount {
  monaco: typeof MonacoNs;
  editor: MonacoNs.editor.IStandaloneCodeEditor;
  surface: MonacoSurface;
}

export type MonacoEditorHook = (mount: MonacoEditorMount, owned: DisposableStore) => (() => void) | void;

// Each registration owns one attachment per editor, even if two
// activations supply the same callback. Publish ownership before invoking
// user code because mounting can synchronously dispose either side.
interface Registration {
  hook: MonacoEditorHook;
}
interface Entry {
  mount: MonacoEditorMount;
  attachments: Map<Registration, DisposableStore>;
}
const hooks = new Set<Registration>();
const mounted = new Set<Entry>();

function attach(entry: Entry, registration: Registration) {
  if (!mounted.has(entry) || !hooks.has(registration) || entry.attachments.has(registration)) return;
  const owned = new DisposableStore();
  entry.attachments.set(registration, owned);
  try {
    const cleanup = registration.hook(entry.mount, owned);
    if (cleanup) owned.addFn(cleanup);
  } catch (error) {
    entry.attachments.delete(registration);
    owned.dispose();
    throw error;
  }
}

/** Registers a hook for live and future editors. */
export function registerMonacoEditorHook(hook: MonacoEditorHook): () => void {
  const registration = { hook };
  hooks.add(registration);
  const release = () => {
    if (!hooks.delete(registration)) return;
    for (const entry of [...mounted]) {
      const owned = entry.attachments.get(registration);
      entry.attachments.delete(registration);
      owned?.dispose();
    }
  };
  try {
    for (const entry of [...mounted]) attach(entry, registration);
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

/** Called by monaco.ts when an editor (or diff sub-editor) is created. */
export function notifyMonacoEditorCreated(mount: MonacoEditorMount): void {
  const entry: Entry = { mount, attachments: new Map() };
  mounted.add(entry);
  const release = () => {
    if (!mounted.delete(entry)) return;
    for (const owned of entry.attachments.values()) owned.dispose();
    entry.attachments.clear();
  };
  const listener = mount.editor.onDidDispose(release);
  try {
    for (const registration of [...hooks]) attach(entry, registration);
  } catch (error) {
    release();
    listener.dispose();
    throw error;
  }
}
