// The focused pane owns the binding. A plugin activation only leases access
// to it. Neither reopening a file nor reactivating can revive old snapshots.
import { fileCopyUri, workingCopies } from '@host/documents';
import type { CodeEditor } from '@host/editor';
import { SELECTION_LIMIT, type SelectionTarget } from '@host/selection';
import {
  serviceRegistry,
  FileEditorService,
  type EditorSnapshot,
  type EditorInput,
  type EditorProject,
  type FileEditorApi,
} from '@host/services';

interface Binding {
  machine: string;
  path: string;
  pane: string;
  editor: CodeEditor;
  readOnly: () => boolean;
  save: () => Promise<boolean>;
}
type Listener = Parameters<FileEditorApi['subscribe']>[0];
let active: Binding | undefined;
let serviceOwner: { api: FileEditorApi; emit: Listener } | undefined;
let selectionOwner: AbortController | undefined;

function retireSelection() {
  const previous = selectionOwner;
  selectionOwner = undefined;
  previous?.abort();
}

function editRange(editor: CodeEditor, model: NonNullable<ReturnType<CodeEditor['getModel']>>, start: number, end: number, text: string) {
  const from = model.getPositionAt(start),
    to = model.getPositionAt(end);
  if (model.getOffsetAt(from) !== start || model.getOffsetAt(to) !== end) return false;
  editor.pushUndoStop();
  const ok = editor.executeEdits('files.editor', [
    { range: { startLineNumber: from.lineNumber, startColumn: from.column, endLineNumber: to.lineNumber, endColumn: to.column }, text },
  ]);
  editor.pushUndoStop();
  return ok;
}

// A menu needs only a bounded range. Never materialize the entire document
// or keep it in a closure while waiting for the user or the verifier.
export function captureSelection(editor: CodeEditor): SelectionTarget | undefined {
  const binding = active;
  if (!binding || binding.editor !== editor || !serviceOwner) return;
  const service = serviceRegistry.binding(FileEditorService);
  const selections = editor.getSelections();
  const model = editor.getModel();
  if (service?.impl !== serviceOwner.api || selections?.length !== 1 || !model || model.isDisposed()) return;
  const range = selections[0]!;
  const start = model.getOffsetAt(range.getStartPosition());
  const end = model.getOffsetAt(range.getEndPosition());
  if (end <= start || end - start > SELECTION_LIMIT) return;
  if (!selectionOwner) {
    const lease = new AbortController();
    selectionOwner = lease;
    const changed = editor.onDidChangeModel(retireSelection);
    lease.signal.addEventListener('abort', () => changed.dispose(), { once: true });
  }
  const { signal } = selectionOwner;
  const version = model.getVersionId();
  const readOnly = binding.readOnly();
  const current = () =>
    !signal.aborted &&
    active === binding &&
    serviceRegistry.binding(FileEditorService) === service &&
    editor.getModel() === model &&
    !model.isDisposed() &&
    model.getVersionId() === version;
  return {
    signal,
    current,
    text: model.getValueInRange(range),
    readOnly,
    replace: (text) => !readOnly && current() && !binding.readOnly() && editRange(editor, model, start, end, text),
  };
}

export function bindEditor(binding: Binding) {
  const { editor } = binding;
  const content = editor.onDidChangeModelContent(() => {
    if (active === binding) {
      retireSelection();
      serviceOwner?.emit('content');
    }
  });
  const cursor = editor.onDidChangeCursorSelection(() => {
    if (active === binding) {
      retireSelection();
      serviceOwner?.emit('selection');
    }
  });
  active = binding;
  retireSelection();
  serviceOwner?.emit('focus');
  return () => {
    content.dispose();
    cursor.dispose();
    if (active === binding) {
      active = undefined;
      retireSelection();
      serviceOwner?.emit('focus');
    }
  };
}

export function startEditorService() {
  const listeners = new Set<Listener>();
  const emit: Listener = (event) => {
    for (const fn of [...listeners]) {
      try {
        fn(event);
      } catch (error) {
        console.warn('Editor listener failed', error);
      }
    }
  };
  const owners = new WeakMap<EditorSnapshot, { binding: Binding; model: ReturnType<CodeEditor['getModel']> }>();
  function resolve(s: EditorSnapshot) {
    const owner = owners.get(s);
    if (
      serviceOwner?.api !== api ||
      !owner ||
      active !== owner.binding ||
      !owner.model ||
      owner.model.isDisposed() ||
      owner.model !== active.editor.getModel() ||
      owner.model.getVersionId() !== s.version
    )
      return;
    return { binding: active, model: owner.model };
  }
  const pendingInputs = new Set<() => void>();
  const projects = new WeakSet<EditorProject>();
  const directory = (s: EditorSnapshot) => s.path.slice(0, s.path.lastIndexOf('/')) || '/';
  const prefix = (root: string) => (root === '/' ? '/' : root + '/');
  const relativeName = (value: string) => value.split('/').every((part) => part && part !== '.' && part !== '..' && !part.includes('\0'));
  function currentVersion(s: EditorSnapshot, project?: EditorProject) {
    if (!resolve(s)) return false;
    if (!project) return true;
    const base = prefix(project.root);
    return projects.has(project) && s.machine === project.machine && s.path.startsWith(base) && relativeName(s.path.slice(base.length));
  }
  function projectUri(s: EditorSnapshot, relative: string, project?: EditorProject) {
    if (!currentVersion(s, project) || !s.path.startsWith('/') || !relativeName(relative)) return;
    return fileCopyUri(s.machine, prefix(project?.root ?? directory(s)) + relative);
  }
  function retained(uri: string): EditorInput | undefined {
    const copy = workingCopies.get(uri);
    const model = copy?.model;
    if (!copy || !model || copy.disposed || model.isDisposed?.()) return;
    const version = model.getVersionId?.() ?? model.getAlternativeVersionId();
    const valid = () =>
      serviceOwner?.api === api &&
      !copy.disposed &&
      workingCopies.get(uri) === copy &&
      copy.model === model &&
      !model.isDisposed?.() &&
      (model.getVersionId?.() ?? model.getAlternativeVersionId()) === version;
    return {
      text: model.getValue(),
      valid,
      subscribe(fn) {
        return copy.subscribe(() => {
          if (!valid()) fn();
        });
      },
    };
  }
  const api: FileEditorApi = {
    currentVersion,
    captureProject(s) {
      if (!resolve(s) || !s.path.startsWith('/') || !relativeName(s.path.slice(1))) return;
      const project = Object.freeze({ machine: s.machine, root: directory(s) });
      projects.add(project);
      return project;
    },
    projectInput(s, relative, project) {
      const uri = projectUri(s, relative, project);
      return uri ? retained(uri) : undefined;
    },
    onProjectInput(s, relative, opened, project) {
      const uri = projectUri(s, relative, project);
      if (!uri) return () => {};
      const stop = () => {
        pendingInputs.delete(stop);
        off();
      };
      const deliver = () => {
        if (serviceOwner?.api !== api) return;
        const input = retained(uri);
        if (!input) return;
        stop();
        try {
          opened(input);
        } catch (error) {
          console.warn('Editor input listener failed', error);
        }
      };
      const off = workingCopies.onModel(uri, deliver);
      pendingInputs.add(stop);
      deliver();
      return stop;
    },
    current() {
      if (serviceOwner?.api !== api || !active) return;
      const { machine, path, pane, editor, readOnly } = active;
      const model = editor.getModel();
      const selection = editor.getSelection();
      if (!model || model.isDisposed() || !selection) return;
      const snapshot = Object.freeze({
        machine,
        path,
        pane,
        version: model.getVersionId(),
        readOnly: readOnly(),
        text: model.getValue(),
        start: model.getOffsetAt(selection.getStartPosition()),
        end: model.getOffsetAt(selection.getEndPosition()),
      });
      owners.set(snapshot, { binding: active, model });
      return snapshot;
    },
    subscribe(fn) {
      if (serviceOwner?.api === api) listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    replace(s, start, end, text) {
      const target = resolve(s);
      if (
        !target ||
        s.readOnly ||
        target.binding.readOnly() ||
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        end < start ||
        end > s.text.length
      )
        return false;
      return editRange(target.binding.editor, target.model, start, end, text);
    },
    reveal(s, line) {
      const target = resolve(s);
      if (!target || !Number.isSafeInteger(line) || line < 1 || line > target.model.getLineCount()) return false;
      target.binding.editor.setPosition({ lineNumber: line, column: 1 });
      target.binding.editor.revealLineInCenter(line);
      return true;
    },
    async save(s) {
      const target = resolve(s);
      if (!target || s.readOnly || target.binding.readOnly()) return false;
      return target.binding.save();
    },
  };
  serviceOwner = { api, emit };
  retireSelection();
  return {
    api,
    dispose() {
      listeners.clear();
      for (const stop of pendingInputs) stop();
      if (serviceOwner?.api === api) {
        serviceOwner = undefined;
        retireSelection();
      }
    },
  };
}

export function editorSaved(machine: string, path: string) {
  if (active?.machine === machine && active.path === path) serviceOwner?.emit('saved');
}
