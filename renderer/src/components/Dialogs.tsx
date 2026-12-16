import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { File, Folder } from 'lucide-react';
import { closeDialog, useDialog, type DialogRequest, type NewWorkspace, type UnsavedAnswer } from '@workspace/ui/dialogState';
import { TextComparison } from './TextComparison';
import type { FolderProblem } from '../lib/paths';
import { startDownload } from '../plugin-host/platform/transfers';
import { FileIcon } from '@workspace/session-views/fileIcons';
import { formatSize } from '../lib/files';
import { join, parentOf, tildePath } from '../lib/paths';
import { useStore } from '../state/store';
import { forgetDir, recentDirs, rememberDir, rememberWorkspaceMachine } from '../state/recentDirs';
import { t } from '../i18n';
import { match } from '@workspace/ui/match';
import {
  disabledTriggerProps,
  List,
  Select,
  Tooltip,
  Truncate,
  useSelectionMode,
  type DisabledReason,
  type SelectionStore,
} from '@workspace/ui';
import { Highlight } from '@workspace/ui/Highlight';
import { Dialog as Frame } from '@workspace/ui/Dialog';
import { Presence } from '@workspace/ui/presence';
import { useWorkspaceSections } from './workspaceSections';
import { UndoHistoryDialog } from './UndoHistory';
import { PathBar, folderKey, useFolder } from './PathBar';
import { FolderCheckNote, folderProblemText, PathInput, problemOf, resolveFolder, typedFolder, useFolderCheck } from './PathInput';

/** Renders the pending dialog request (see dialog.ts), and the one answered
 * last while its exit plays; the keyboard goes back where it was (usually a
 * terminal) when it closes (the overlay stack, ui/overlay.ts). */
export function Dialogs() {
  const current = useDialog((s) => s.current);
  return <Presence value={current}>{(req) => <Request req={req} />}</Presence>;
}

function Request({ req }: { req: DialogRequest }) {
  if (req.kind === 'confirm') return <ConfirmDialog req={req} />;
  if (req.kind === 'download') return <DownloadDialog req={req} />;
  if (req.kind === 'unsaved') return <UnsavedDialog req={req} />;
  if (req.kind === 'saveAs') return <SaveAsDialog req={req} />;
  if (req.kind === 'undoHistory') return <UndoHistoryDialog req={req} />;
  return <WorkspaceDialog req={req} />;
}

function ConfirmDialog({ req }: { req: Extract<DialogRequest, { kind: 'confirm' }> }) {
  const [checked, setChecked] = useState(!!req.checked);
  const comparison = typeof req.message === 'string' ? undefined : req.message;
  const previewOnly = comparison && comparison.kind !== 'replace';
  const cancelFirst = req.danger || comparison?.kind === 'replace';
  const cancel = useRef<HTMLButtonElement>(null);
  // Replacing an open request can reuse the focused primary button.
  useLayoutEffect(() => {
    if (cancelFirst) cancel.current?.focus();
  }, [req, cancelFirst]);
  // A request that replaces another one shown starts from its own state.
  useEffect(() => setChecked(!!req.checked), [req]);
  const done = (ok: boolean, alt = false, extra = false) => {
    closeDialog(req);
    req.resolve(ok, req.check !== undefined ? checked : undefined, alt, extra);
  };
  return (
    <Frame title={req.title} onCancel={() => done(false)}>
      <div className="dialog-body">
        {typeof req.message === 'string' ? req.message : <TextComparison change={req.message} />}
        {req.check !== undefined && (
          <label className="row dialog-check">
            <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
            <span>{req.check}</span>
          </label>
        )}
      </div>
      <div className="dialog-actions">
        {req.extra && (
          <button data-answer="extra" className="dialog-extra" onClick={() => done(false, false, true)}>
            {req.extra}
          </button>
        )}
        {/* Enter cancels a destructive action unless the user moves to it. */}
        {!previewOnly && (
          <button ref={cancel} autoFocus={cancelFirst} onClick={() => done(false)}>
            {req.cancel ?? t('dialog.cancel')}
          </button>
        )}
        {req.alt && (
          <button data-answer="alt" onClick={() => done(false, true)}>
            {req.alt}
          </button>
        )}
        <button className={req.danger ? 'primary danger' : 'primary'} autoFocus={!cancelFirst} onClick={() => done(true)}>
          {req.confirm}
        </button>
      </div>
    </Frame>
  );
}

/** Before the app closes (or a hub switch replaces its window): the files
 * with unsaved changes, each with where it is (machine, workspace, tab) and
 * Show, which keeps the app open and shows it; Save All, Don't Save or
 * Cancel. */
function UnsavedDialog({ req }: { req: Extract<DialogRequest, { kind: 'unsaved' }> }) {
  const done = (v: UnsavedAnswer) => {
    closeDialog(req);
    req.resolve(v);
  };
  return (
    <Frame title={t(req.switching ? 'unsaved.switchTitle' : 'unsaved.quitTitle')} onCancel={() => done('cancel')}>
      <div className="dialog-body">
        {t(req.switching ? 'unsaved.switchMessage' : 'unsaved.quitMessage', { n: req.files.length })}
        <ul className="unsaved-list">
          {req.files.map((f, i) => (
            <li key={i} className="unsaved-file">
              <FileIcon name={f.name} kind="file" />
              <Truncate text={f.name} className="unsaved-name" />
              <Truncate text={f.place} className="unsaved-place muted" />
              <button data-show={i} onClick={() => done({ show: i })}>
                {t('unsaved.show')}
              </button>
            </li>
          ))}
        </ul>
      </div>
      <div className="dialog-actions">
        <button type="button" onClick={() => done('cancel')}>
          {t('dialog.cancel')}
        </button>
        <button type="button" data-answer="discard" onClick={() => done('discard')}>
          {t('unsaved.discard')}
        </button>
        {/* Saving loses nothing: the keyboard starts on it. */}
        <button type="button" className="primary" autoFocus onClick={() => done('save')}>
          {t('unsaved.saveAll')}
        </button>
      </div>
    </Frame>
  );
}

/** A new workspace's directory, name and plugin sections, its machine too
 * when the request offers a choice (req.pickMachine), or an existing one's
 * (req.edit), whose directory may be left empty (its new terminals start in
 * the focused pane's): a form the dialog submits (Enter in a field, Create
 * or Save). */
function WorkspaceDialog({ req }: { req: Extract<DialogRequest, { kind: 'workspace' }> }) {
  const edit = req.edit;
  // The machine: req.m, or one the user chooses among the connected ones.
  const [m, setM] = useState(req.m);
  const machine = useStore((s) => s.machines[m]?.label ?? m);
  const choices = useStore(
    useShallow((s) => (req.pickMachine ? s.order.filter((id) => !s.machines[id]?.code && s.machines[id]?.status === 'ready') : [])),
  );
  const labels = useStore(useShallow((s) => Object.fromEntries(choices.map((id) => [id, s.machines[id]?.label ?? id]))));
  const [cwd, setCwd] = useState(req.cwd);
  // The folder was typed or chosen: another machine chosen keeps it.
  const [touched, setTouched] = useState(false);
  const [label, setLabel] = useState(edit?.name ?? '');
  const sections = useWorkspaceSections(req);
  // The folders of earlier workspaces on the machine (state/recentDirs.ts).
  const [recentTick, setRecentTick] = useState(0);
  const recent = useMemo(() => recentDirs(m), [m, recentTick]);

  // A request that replaces another one shown starts from its own state.
  useEffect(() => {
    setM(req.m);
    setCwd(req.cwd);
    setTouched(false);
    setLabel(req.edit?.name ?? '');
  }, [req]);
  // What the machine says of the typed folder: the absolute path it
  // resolves to, or why it cannot be used; undefined while unknown.
  const checked = useFolderCheck(m, cwd);
  const [failed, setFailed] = useState<{ path: string; problem: FolderProblem }>();
  const typed = typedFolder(cwd);

  // A submit's failure stands until the folder is typed again.
  const check = failed?.path === typed ? { path: typed, problem: failed.problem } : checked;
  const problem = check?.problem;

  const done = (v: NewWorkspace | undefined) => {
    closeDialog(req);
    req.resolve(v);
  };
  const result = (resolvedCwd: string): NewWorkspace => {
    // Offered first next time, on this machine (and the machine first, for a new one).
    if (resolvedCwd) rememberDir(m, resolvedCwd);
    if (!edit) rememberWorkspaceMachine(m);
    const commitExtensions = sections.commits();
    return {
      ...(req.pickMachine ? { m } : {}),
      cwd: resolvedCwd,
      label: label.trim(),
      ...(commitExtensions ? { commitExtensions } : {}),
    };
  };
  // Create or Save says why it cannot act now; Enter in a field asks the same.
  const why: DisabledReason | undefined = problem
    ? { text: folderProblemText(problem) }
    : !sections.valid
      ? { text: t('editWorkspace.invalid') }
      : undefined;
  const submit = async () => {
    if (why) return;
    // A workspace without a directory follows its focused pane.
    if (!typed) return done(result(''));
    try {
      done(result(await resolveFolder(m, typed)));
    } catch (err) {
      setFailed({ path: typed, problem: problemOf(err) });
    }
  };

  const submitRef = useRef(submit);
  submitRef.current = submit;
  const doneRef = useRef(done);
  doneRef.current = done;
  const onSectionSubmit = useCallback(() => void submitRef.current(), []);
  const onSectionCancel = useCallback(() => doneRef.current(undefined), []);

  return (
    <Frame
      title={t(edit ? 'editWorkspace.title' : 'newWorkspace.title', { machine })}
      onCancel={() => done(undefined)}
      onSubmit={() => void submit()}
      data-workspace-dialog={edit ? 'edit' : 'new'}
    >
      <div className="dialog-body form">
        {choices.length > 1 && choices.includes(m) && (
          <label>
            <span>{t('newWorkspace.machine')}</span>
            <Select
              aria-label={t('newWorkspace.machine')}
              items={choices.map((id) => ({ value: id, label: labels[id] ?? id }))}
              value={m}
              onChange={(next) => {
                if (next === m) return;
                // The folder starts where it would on that machine, unless one was typed.
                if (!touched && req.pickMachine) setCwd(req.pickMachine(next));
                setFailed(undefined);
                setM(next);
              }}
            />
          </label>
        )}
        <label>
          <span>{t('newWorkspace.cwd')}</span>
          <PathInput
            key={m}
            m={m}
            autoFocus
            value={cwd}
            placeholder={t('editWorkspace.cwdPlaceholder')}
            onChange={(v) => {
              setTouched(true);
              setCwd(v);
            }}
            onEnter={() => void submit()}
            recent={recent}
            onForgetRecent={(dir) => {
              forgetDir(m, dir);
              setRecentTick((n) => n + 1);
            }}
          />
        </label>
        <FolderCheckNote check={check} typed={cwd} />
        <label>
          <span>{t('newWorkspace.label')}</span>
          <input
            spellCheck={false}
            value={label}
            placeholder={t('newWorkspace.labelPlaceholder')}
            onChange={(e) => setLabel(e.target.value)}
          />
        </label>
        {sections.render({ m, workspaceId: edit?.id, onSubmit: onSectionSubmit, onCancel: onSectionCancel })}
        <div className="muted small">
          {t(edit ? 'editWorkspace.hint' : recent.length ? 'newWorkspace.hintRecent' : 'newWorkspace.hint')}
        </div>
      </div>
      <div className="dialog-actions">
        <button type="button" onClick={() => done(undefined)}>
          {t('dialog.cancel')}
        </button>
        <Tooltip disabledReason={why}>
          <button type="submit" className="primary" {...disabledTriggerProps(why)}>
            {t(edit ? 'editWorkspace.save' : 'newWorkspace.create')}
          </button>
        </Tooltip>
      </div>
    </Frame>
  );
}

/** Chooses entries of a directory of a machine to download: a checklist
 * (the kit's List, always in its selection mode: Select All and the count
 * in its bar, Shift for a range), directories entered and left; one
 * download takes them all (the hub zips directories and several entries).
 * The filter narrows what is shown and what Select All takes; what was
 * checked before stays checked, and the foot says how many of the checked
 * the filter hides, since Download takes them too. */
function DownloadDialog({ req }: { req: Extract<DialogRequest, { kind: 'download' }> }) {
  const machine = useStore((s) => s.machines[req.m]?.label ?? req.m);
  const home = useStore((s) => s.machines[req.m]?.info?.home);
  const [dir, setDir] = useState(req.dir);
  const folder = useFolder(req.m, dir);
  const list = folder.entries && folder;
  const error = folder.error ? t('download.listFailed', { dir, error: folder.error }) : '';
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const [query, setQuery] = useState('');
  // The list's cursor and a Shift range's anchor.
  const [cursor, setCursor] = useState<{ cursor?: string; anchor?: string }>({});
  // A checklist: always choosing, no Done (Download ends it), Escape the dialog's.
  const checking = useSelectionMode(true);
  const mode = useMemo(() => ({ ...checking, fixed: true }), [checking]);

  // Another folder starts with nothing checked and no filter.
  useEffect(() => {
    setChecked(new Set());
    setQuery('');
    setCursor({});
  }, [dir, req.m]);

  const done = () => {
    closeDialog(req);
    req.resolve(undefined);
  };
  const path = folder.path;
  const full = (name: string) => join(path.replace(/(.)\/$/, '$1'), name);
  const entries = useMemo(() => list?.entries ?? [], [list]);
  // The entries the filter shows, with the characters it matched.
  const shown = useMemo(
    () =>
      entries.flatMap((e) => {
        const m = match(query, e.name);
        return m ? [{ e, ranges: m.ranges }] : [];
      }),
    [entries, query],
  );
  // The list's selection is what is checked among the entries shown; what
  // the filter hides stays checked.
  const store: SelectionStore = useMemo(() => {
    const names = new Set(shown.map((x) => x.e.name));
    const inView = (n: string | undefined) => (n !== undefined && names.has(n) ? n : undefined);
    return {
      value: {
        selection: shown.map((x) => x.e.name).filter((n) => checked.has(n)),
        cursor: inView(cursor.cursor),
        anchor: inView(cursor.anchor),
      },
      set: (next) => {
        setCursor({ cursor: next.cursor, anchor: next.anchor });
        setChecked((prev) => new Set([...[...prev].filter((n) => !names.has(n)), ...next.selection]));
      },
    };
  }, [shown, checked, cursor]);
  const hidden = [...checked].filter((n) => !shown.some((x) => x.e.name === n)).length;
  const enter = (name: string) => {
    const e = entries.find((x) => x.name === name);
    if (e?.is_dir) setDir(full(e.name));
  };
  const why: DisabledReason | undefined = checked.size === 0 ? { text: t('download.pickFirst') } : undefined;
  const download = () => {
    if (checked.size === 0) return;
    startDownload(
      req.m,
      entries.filter((e) => checked.has(e.name)).map((e) => full(e.name)),
    );
    done();
  };

  return (
    <Frame title={t('download.title', { machine })} onCancel={done}>
      <div className="dialog-body download-body">
        <PathBar path={path} home={home} onGo={setDir} />
        {entries.length > 0 && (
          <input
            className="input download-filter"
            value={query}
            placeholder={t('download.filter')}
            aria-label={t('download.filter')}
            spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              // Escape clears the filter before it closes the dialog.
              if (e.key === 'Escape' && query) {
                e.stopPropagation();
                setQuery('');
              }
            }}
          />
        )}
        <div
          className="download-list"
          onKeyDownCapture={(e) => {
            // Up a folder, or into the one the keyboard is on (⌘↑ ⌘↓ on
            // macOS, Alt elsewhere; Backspace outside the filter).
            const k = folderKey(e.nativeEvent);
            const row = (e.target as HTMLElement).closest<HTMLElement>('[data-sel-id]');
            if (k === 'up') setDir(parentOf(path));
            else if (k === 'into' && row) enter(row.dataset.selId ?? '');
            else return;
            e.preventDefault();
            e.stopPropagation();
          }}
        >
          <List<(typeof shown)[number]>
            label={path}
            items={shown}
            getKey={(x) => x.e.name}
            textValue={(x) => x.e.name}
            multiple
            selection={store}
            selectionMode={mode}
            loading={!list && !error}
            error={error || undefined}
            empty={entries.length > 0 ? t('download.noMatch') : list ? t('download.empty') : undefined}
            onAction={(name) => enter(name)}
            renderRow={({ e, ranges }) => (
              <span className="download-row" data-dir={e.is_dir ? e.name : undefined}>
                {e.is_dir ? <Folder aria-hidden /> : <File aria-hidden />}
                {e.is_dir ? (
                  <button type="button" className="link download-name" tabIndex={-1} onClick={() => setDir(full(e.name))}>
                    <Highlight text={e.name} ranges={ranges} />
                  </button>
                ) : (
                  <span className="download-name">
                    <Highlight text={e.name} ranges={ranges} />
                  </span>
                )}
                <span className="muted small">{e.is_dir ? '' : formatSize(e.size)}</span>
              </span>
            )}
          />
        </div>
        <div className="muted small">{t('download.hint')}</div>
      </div>
      <div className="dialog-actions">
        <span className="muted small spacer" data-download-count="">
          {checked.size > 0 &&
            (hidden > 0 ? t('download.selectedHidden', { n: checked.size, hidden }) : t('download.selected', { n: checked.size }))}
        </span>
        <button type="button" onClick={done}>
          {t('dialog.cancel')}
        </button>
        <Tooltip disabledReason={why}>
          <button type="button" className="primary" onClick={download} {...disabledTriggerProps(why)}>
            {t('download.button')}
          </button>
        </Tooltip>
      </div>
    </Frame>
  );
}

/** Whether a name can be a file's in a folder: no slash, not . or .., no
 * control characters. */
const fileNameOk = (name: string) => !!name && name !== '.' && name !== '..' && !/[/\x00-\x1f\x7f]/.test(name);

/** Where a new file goes on a machine: its name, and its folder, typed (the
 * folders that complete it offered) or browsed below (folders entered, a
 * file's name taken, Up and the crumbs as everywhere); resolves with the
 * file's path. A name that is there already is noted. */
function SaveAsDialog({ req }: { req: Extract<DialogRequest, { kind: 'saveAs' }> }) {
  const machine = useStore((s) => s.machines[req.m]?.label ?? req.m);
  const home = useStore((s) => s.machines[req.m]?.info?.home);
  const [dirText, setDirText] = useState(() => tildePath(req.dir, home));
  const [name, setName] = useState(req.name);
  const [failed, setFailed] = useState<{ path: string; problem: FolderProblem }>();
  // The folder listed: the typed one once the machine resolved it.
  const [shown, setShown] = useState(req.dir);
  const checked = useFolderCheck(req.m, dirText);
  useEffect(() => {
    if (checked?.resolved) setShown(checked.resolved);
  }, [checked?.resolved]);
  const folder = useFolder(req.m, shown);
  const nameRef = useRef<HTMLInputElement>(null);
  // The name's stem is selected, as save dialogs do.
  useEffect(() => {
    const el = nameRef.current;
    if (!el) return;
    el.focus();
    const dot = req.name.lastIndexOf('.');
    el.setSelectionRange(0, dot > 0 ? dot : req.name.length);
  }, [req]);
  const typed = typedFolder(dirText);
  const check = failed?.path === typed ? { path: typed, problem: failed.problem } : checked;
  const trimmed = name.trim();
  const nameOk = fileNameOk(trimmed);
  const entries = (folder.entries ?? []).filter((e) => !e.name.startsWith('.'));
  const there = entries.some((e) => !e.is_dir && e.name === trimmed) && checked?.resolved === folder.path;
  const go = (p: string) => {
    setDirText(tildePath(p, home));
    setShown(p);
  };

  const done = (path: string | undefined) => {
    closeDialog(req);
    req.resolve(path);
  };
  // Save says why it cannot save now; Enter in a field asks the same.
  const why: DisabledReason | undefined = !nameOk
    ? { text: trimmed ? t('saveAs.badName') : t('saveAs.nameFirst') }
    : check?.problem
      ? { text: folderProblemText(check.problem) }
      : undefined;
  const submit = async () => {
    if (why) return;
    try {
      done(join(await resolveFolder(req.m, typed || '~'), trimmed));
    } catch (err) {
      setFailed({ path: typed, problem: problemOf(err) });
    }
  };

  return (
    <Frame title={t('saveAs.title', { machine })} onCancel={() => done(undefined)} onSubmit={() => void submit()}>
      <div className="dialog-body form" data-form="save-as">
        <label>
          <span>{t('saveAs.name')}</span>
          <input ref={nameRef} spellCheck={false} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        {trimmed && !nameOk && <div className="error small">{t('saveAs.badName')}</div>}
        {nameOk && there && <div className="muted small">{t('saveAs.there', { name: trimmed })}</div>}
        <label>
          <span>{t('saveAs.folder')}</span>
          <PathInput m={req.m} value={dirText} onChange={setDirText} />
        </label>
        <FolderCheckNote check={check} typed={dirText} />
        <div className="save-as-browser">
          <PathBar path={folder.path} home={home} onGo={go} />
          <div
            className="save-as-list"
            role="listbox"
            aria-label={folder.path}
            onKeyDown={(e) => {
              const k = folderKey(e.nativeEvent);
              const row = (e.target as HTMLElement).closest<HTMLElement>('[data-dir]');
              if (k === 'up') go(parentOf(folder.path));
              else if (k === 'into' && row?.dataset.dir) go(join(folder.path, row.dataset.dir));
              else return;
              e.preventDefault();
            }}
          >
            {entries.map((e) => (
              <button
                key={e.name}
                type="button"
                role="option"
                aria-selected={!e.is_dir && e.name === trimmed}
                className={`save-as-row${e.is_dir ? '' : ' file'}`}
                data-dir={e.is_dir ? e.name : undefined}
                onClick={() => (e.is_dir ? go(join(folder.path, e.name)) : setName(e.name))}
              >
                <FileIcon name={e.name} kind={e.is_dir ? 'dir' : 'file'} />
                <Truncate text={e.name} />
              </button>
            ))}
            {!folder.entries && !folder.error && <div className="muted small pad">{t('saveAs.loading')}</div>}
            {folder.entries && entries.length === 0 && <div className="muted small pad">{t('saveAs.empty')}</div>}
            {folder.error && <div className="error small pad">{folder.error}</div>}
          </div>
        </div>
      </div>
      <div className="dialog-actions">
        <button type="button" onClick={() => done(undefined)}>
          {t('dialog.cancel')}
        </button>
        <Tooltip disabledReason={why}>
          <button type="submit" className="primary" {...disabledTriggerProps(why)}>
            {t('saveAs.save')}
          </button>
        </Tooltip>
      </div>
    </Frame>
  );
}
