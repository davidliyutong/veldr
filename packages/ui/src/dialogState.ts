// In-app dialogs replacing the browser's confirm() and prompt(): callers
// await a result, Dialogs.tsx renders the request. One dialog is shown at a
// time; a new request cancels the previous one.

import { create } from 'zustand';
import { t } from './i18n/kit';

export interface NewWorkspace {
  /** The machine chosen, where the dialog offered a choice (pickMachine). */
  m?: string;
  cwd: string;
  label: string;
  /** Runs post-save commits registered by active workspace dialog sections. */
  commitExtensions?(m: string, workspaceId: string): Promise<void>;
}

// Only the host renders the comparison. Commands contribute plain text.
export type TextChange = { kind: 'unchanged'; text: string } | { kind: 'preview' | 'replace'; before: string; after: string };

export type DialogRequest =
  | {
      kind: 'confirm';
      title: string;
      message: string | TextChange;
      confirm: string;
      danger?: boolean;
      /** A checkbox shown under the message, with its initial state. */
      check?: string;
      checked?: boolean;
      /** A third answer between Cancel and confirm (Don't Save). */
      alt?: string;
      /** What the Cancel button says (Skip), Cancel by default. */
      cancel?: string;
      /** A fourth answer, at the start of the row (Skip beside Cancel). */
      extra?: string;
      resolve(ok: boolean, checked?: boolean, alt?: boolean, extra?: boolean): void;
    }
  | {
      kind: 'workspace';
      m: string;
      cwd: string;
      /** A new workspace whose machine may be chosen among the connected
       * ones (m first); the folder then starts as this gives it for the
       * machine chosen. */
      pickMachine?: (m: string) => string;
      /** Set when an existing workspace is edited: its name (and id, for
       * plugin workspace dialog sections). Its directory may then be left empty. */
      edit?: { name: string; id?: string };
      resolve(v: NewWorkspace | undefined): void;
    }
  | { kind: 'download'; m: string; dir: string; resolve(v: undefined): void }
  | {
      kind: 'saveAs';
      m: string;
      /** The folder it starts in, and the name it offers. */
      dir: string;
      name: string;
      /** The new file's path, or undefined when cancelled. */
      resolve(path: string | undefined): void;
    }
  | {
      /** The window's undo history (ui/undoHistory.ts), its entries to
       * undo; resolves when it closes. */
      kind: 'undoHistory';
      resolve(v: undefined): void;
    }
  | {
      kind: 'unsaved';
      /** The files with unsaved changes, and where each is. */
      files: { name: string; place: string }[];
      /** A hub switch replaces the window, rather than its closing. */
      switching?: boolean;
      /** Save all, Don't Save, Cancel, or show the file at that index. */
      resolve(v: UnsavedAnswer | undefined): void;
    };

export const useDialog = create<{ current?: DialogRequest }>(() => ({}));

function show(req: DialogRequest) {
  const prev = useDialog.getState().current;
  if (prev?.kind === 'confirm') prev.resolve(false);
  else if (prev) prev.resolve(undefined);
  useDialog.setState({ current: req });
}

/** Closes the dialog shown for req (if it still is). */
export function closeDialog(req: DialogRequest) {
  if (useDialog.getState().current === req) useDialog.setState({ current: undefined });
}

export function confirmDialog(
  opts: { title: string; message: string | TextChange; confirm: string; danger?: boolean },
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const cancel = () => {
      closeDialog(req);
      resolve(false);
    };
    const req: DialogRequest = {
      kind: 'confirm',
      ...opts,
      resolve(ok) {
        signal?.removeEventListener('abort', cancel);
        resolve(ok);
      },
    };
    signal?.addEventListener('abort', cancel, { once: true });
    show(req);
    if (signal?.aborted) cancel();
  });
}

/** A confirmation with a checkbox: resolves with the box's state when
 * confirmed, undefined when cancelled. */
export function confirmCheckDialog(opts: {
  title: string;
  message: string;
  confirm: string;
  danger?: boolean;
  check: string;
  checked: boolean;
}): Promise<{ checked: boolean } | undefined> {
  return new Promise((resolve) =>
    show({ kind: 'confirm', ...opts, resolve: (ok, checked) => resolve(ok ? { checked: !!checked } : undefined) }),
  );
}

/** A question with three answers, cancel (Escape too), alt and confirm,
 * a fourth one (extra) when given, and a box to tick: resolves with the
 * answer and the box's state. */
export function choiceDialog(opts: {
  title: string;
  message: string;
  confirm: string;
  alt: string;
  cancel?: string;
  extra?: string;
  check?: string;
  checked?: boolean;
  /** Confirming destroys something: Cancel has the keyboard. */
  danger?: boolean;
}): Promise<{ answer: 'confirm' | 'alt' | 'extra' | 'cancel'; checked: boolean }> {
  return new Promise((resolve) =>
    show({
      kind: 'confirm',
      ...opts,
      resolve: (ok, checked, alt, extra) =>
        resolve({ answer: ok ? 'confirm' : alt ? 'alt' : extra ? 'extra' : 'cancel', checked: !!checked }),
    }),
  );
}

/** Asks whether to save changes before they are closed: save, discard
 * (Don't Save) or cancel (Escape, Cancel). */
export function saveChangesDialog(opts: { title: string; message: string }): Promise<'save' | 'discard' | 'cancel'> {
  return new Promise((resolve) =>
    show({
      kind: 'confirm',
      ...opts,
      confirm: t('unsaved.save'),
      alt: t('unsaved.discard'),
      resolve: (ok, _checked, alt) => resolve(ok ? 'save' : alt ? 'discard' : 'cancel'),
    }),
  );
}

/** The answer to quitDialog: save every file, close without saving, keep
 * the window (cancel), or keep it and show a file (its index). */
export type UnsavedAnswer = 'save' | 'discard' | 'cancel' | { show: number };

/** Asks, before the app closes (or switching shows another hub in its
 * window), about the files with unsaved changes it lists with where each
 * is (Escape cancels). */
export function quitDialog(files: { name: string; place: string }[], switching = false): Promise<UnsavedAnswer> {
  return new Promise((resolve) => show({ kind: 'unsaved', files, switching, resolve: (v) => resolve(v ?? 'cancel') }));
}

/** Asks for the working directory and name of a new workspace on machine
 * m; with pickMachine, on another connected machine if the user chooses
 * it (NewWorkspace.m), its folder starting as pickMachine gives it. */
export function newWorkspaceDialog(m: string, cwd: string, pickMachine?: (m: string) => string): Promise<NewWorkspace | undefined> {
  return new Promise((resolve) => show({ kind: 'workspace', m, cwd, ...(pickMachine ? { pickMachine } : {}), resolve }));
}

/** Asks for a workspace's new name, directory (empty: its new terminals
 * start in the focused one's) and optional plugin workspace settings. */
export function editWorkspaceDialog(m: string, cwd: string, name: string, id?: string): Promise<NewWorkspace | undefined> {
  return new Promise((resolve) => show({ kind: 'workspace', m, cwd, edit: id ? { name, id } : { name }, resolve }));
}

/** Lets the user choose entries of directory dir (and the directories
 * around it) on machine m to download; resolves when the dialog closes. */
export function downloadDialog(m: string, dir: string): Promise<undefined> {
  return new Promise((resolve) => show({ kind: 'download', m, dir, resolve }));
}

/** Shows the window's undo history: what can be undone, and why the rest
 * cannot; resolves when the dialog closes. */
export function undoHistoryDialog(): Promise<undefined> {
  return new Promise((resolve) => show({ kind: 'undoHistory', resolve }));
}

/** Asks where on machine m a new file goes: a folder (starting at dir) and
 * a name (offering name); resolves with its path, undefined when
 * cancelled. Whether a file is there already is the caller's to ask. */
export function saveAsDialog(m: string, dir: string, name: string): Promise<string | undefined> {
  return new Promise((resolve) => show({ kind: 'saveAs', m, dir, name, resolve }));
}
