import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { File, Folder } from 'lucide-react';
import { closeDialog, useDialog, type DialogRequest, type FolderProblem, type NewWorkspace, type UnsavedAnswer } from '../dialog';
import { startDownload } from '../download';
import { FileIcon } from '../fileIcons';
import { formatSize } from '../lib/files';
import { join, parentOf, tildePath } from '../lib/paths';
import { useStore } from '../state/store';
import { forgetDir, recentDirs, rememberDir, rememberWorkspaceMachine } from '../state/recentDirs';
import type { PluginDef, WorkspaceDialogExtensionHandle, WorkspaceDialogSectionDef } from '../plugins/api';
import { recordPluginError } from '../plugins/platform';
import { useWorkspaceDialogSections } from '../plugins/registry';
import { t } from '../i18n';
import { match } from '../lib/match';
import { rangeOf } from '../ui/selection';
import { Highlight } from './Highlight';
import { PluginBoundary } from './PluginBoundary';
import { Dialog as Frame } from '../ui/Dialog';
import { Select } from '../ui/Select';
import { PathBar, folderKey, useFolder } from './PathBar';
import { FolderCheckNote, PathInput, problemOf, resolveFolder, typedFolder, useFolderCheck } from './PathInput';

/** Renders the pending dialog request (see dialog.ts). */
export function Dialogs() {
  const req = useDialog((s) => s.current);
  // Focus returns to where it was (usually a terminal) when the dialog closes.
  const returnTo = useRef<Element | null>(null);
  useEffect(() => {
    if (!req) return;
    returnTo.current = document.activeElement;
    return () => (returnTo.current as HTMLElement | null)?.focus?.();
  }, [req]);
  if (!req) return null;
  if (req.kind === 'confirm') return <ConfirmDialog req={req} />;
  if (req.kind === 'download') return <DownloadDialog req={req} />;
  if (req.kind === 'unsaved') return <UnsavedDialog req={req} />;
  if (req.kind === 'saveAs') return <SaveAsDialog req={req} />;
  return <WorkspaceDialog req={req} />;
}

function ConfirmDialog({ req }: { req: Extract<DialogRequest, { kind: 'confirm' }> }) {
  const [checked, setChecked] = useState(!!req.checked);
  // A request that replaces another one shown starts from its own state.
  useEffect(() => setChecked(!!req.checked), [req]);
  const done = (ok: boolean, alt = false, extra = false) => {
    closeDialog(req);
    req.resolve(ok, req.check !== undefined ? checked : undefined, alt, extra);
  };
  return (
    <Frame title={req.title} onCancel={() => done(false)}>
      <div className="dialog-body">
        {req.message}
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
        <button autoFocus={req.danger} onClick={() => done(false)}>
          {req.cancel ?? t('dialog.cancel')}
        </button>
        {req.alt && (
          <button data-answer="alt" onClick={() => done(false, true)}>
            {req.alt}
          </button>
        )}
        <button className={req.danger ? 'primary danger' : 'primary'} autoFocus={!req.danger} onClick={() => done(true)}>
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
              <span className="ellipsis" title={f.name}>
                {f.name}
              </span>
              <span className="unsaved-place muted ellipsis" title={f.place}>
                {f.place}
              </span>
              <button data-show={i} onClick={() => done({ show: i })}>
                {t('unsaved.show')}
              </button>
            </li>
          ))}
        </ul>
      </div>
      <div className="dialog-actions">
        <button onClick={() => done('cancel')}>{t('dialog.cancel')}</button>
        <button data-answer="discard" onClick={() => done('discard')}>
          {t('unsaved.discard')}
        </button>
        <button className="primary" autoFocus onClick={() => done('save')}>
          {t('unsaved.saveAll')}
        </button>
      </div>
    </Frame>
  );
}

let nextWorkspaceReqId = 0;

interface RegisteredWorkspaceExtension {
  pluginId: string;
  handle: WorkspaceDialogExtensionHandle;
}

function WorkspaceDialogSectionInner({
  sectionKey,
  pluginId,
  component: Section,
  m,
  workspaceId,
  viewOnly,
  onHandle,
  onRelease,
  onSubmit,
  onCancel,
}: {
  sectionKey: string;
  pluginId: string;
  component: WorkspaceDialogSectionDef['component'];
  m: string;
  workspaceId?: string;
  viewOnly: boolean;
  onHandle(key: string, pluginId: string, handle: WorkspaceDialogExtensionHandle): void;
  onRelease(key: string): void;
  onSubmit(): void;
  onCancel(): void;
}) {
  const onStateChange = useCallback(
    (handle: WorkspaceDialogExtensionHandle) => onHandle(sectionKey, pluginId, handle),
    [onHandle, sectionKey, pluginId],
  );
  // Release validity and commit hooks if this section unmounts (including when
  // PluginBoundary catches a render crash and unmounts the faulting section).
  useLayoutEffect(() => () => onRelease(sectionKey), [onRelease, sectionKey]);
  return (
    <Section m={m} workspaceId={workspaceId} viewOnly={viewOnly} onStateChange={onStateChange} onSubmit={onSubmit} onCancel={onCancel} />
  );
}

function WorkspaceDialogSectionSlot({
  sectionKey,
  plugin,
  section,
  m,
  workspaceId,
  viewOnly,
  onHandle,
  onRelease,
  onSubmit,
  onCancel,
}: {
  sectionKey: string;
  plugin: PluginDef;
  section: WorkspaceDialogSectionDef;
  m: string;
  workspaceId?: string;
  viewOnly: boolean;
  onHandle(key: string, pluginId: string, handle: WorkspaceDialogExtensionHandle): void;
  onRelease(key: string): void;
  onSubmit(): void;
  onCancel(): void;
}) {
  useLayoutEffect(() => () => onRelease(sectionKey), [onRelease, sectionKey]);
  return (
    <PluginBoundary plugin={t(plugin.title)} pluginId={plugin.id} compact>
      <Suspense fallback={null}>
        <WorkspaceDialogSectionInner
          sectionKey={sectionKey}
          pluginId={plugin.id}
          component={section.component}
          m={m}
          workspaceId={workspaceId}
          viewOnly={viewOnly}
          onHandle={onHandle}
          onRelease={onRelease}
          onSubmit={onSubmit}
          onCancel={onCancel}
        />
      </Suspense>
    </PluginBoundary>
  );
}

/** A new workspace's directory, name and plugin sections, or an existing
 * one's (req.edit), whose directory may be left empty. */
function WorkspaceDialog({ req }: { req: Extract<DialogRequest, { kind: 'workspace' }> }) {
  // The machine: req.m, or one the user chooses among the connected ones
  // when the request offers that (a new workspace from no machine's menu).
  const [m, setM] = useState(req.m);
  const machine = useStore((s) => s.machines[m]?.label ?? m);
  const choices = useStore(
    useShallow((s) => (req.pickMachine ? s.order.filter((id) => !s.machines[id]?.code && s.machines[id]?.status === 'ready') : [])),
  );
  const machineLabels = useStore(useShallow((s) => Object.fromEntries(choices.map((id) => [id, s.machines[id]?.label ?? id]))));
  const viewOnly = useStore((s) => s.viewOnly);
  const edit = !!req.edit;
  const [cwd, setCwd] = useState(req.cwd);
  // The folder typed or chosen by the user, which another machine keeps.
  const [cwdTouched, setCwdTouched] = useState(false);
  // The folders of earlier workspaces on the machine (state/recentDirs.ts).
  const [recentTick, setRecentTick] = useState(0);
  const recent = useMemo(() => recentDirs(m), [m, recentTick]);
  const [label, setLabel] = useState(req.edit?.name ?? '');
  const reqId = useMemo(() => ++nextWorkspaceReqId, [req]);
  const reqIdRef = useRef(reqId);
  reqIdRef.current = reqId;
  const sections = useWorkspaceDialogSections();
  const handlesRef = useRef(new Map<string, RegisteredWorkspaceExtension>());
  const [extensionsValid, setExtensionsValid] = useState(true);

  const syncExtensionsValid = useCallback(() => {
    const prefix = `${reqIdRef.current}:`;
    let ok = true;
    for (const [k, entry] of handlesRef.current) {
      if (!k.startsWith(prefix)) continue;
      if (entry.handle.valid === false) {
        ok = false;
        break;
      }
    }
    setExtensionsValid(ok);
  }, []);

  const handleExtensionState = useCallback(
    (key: string, pluginId: string, handle: WorkspaceDialogExtensionHandle) => {
      handlesRef.current.set(key, { pluginId, handle });
      syncExtensionsValid();
    },
    [syncExtensionsValid],
  );

  const releaseExtensionState = useCallback(
    (key: string) => {
      if (!handlesRef.current.delete(key)) return;
      syncExtensionsValid();
    },
    [syncExtensionsValid],
  );

  // A request that replaces another one shown starts from its own state.
  useEffect(() => {
    setM(req.m);
    setCwd(req.cwd);
    setCwdTouched(false);
    setLabel(req.edit?.name ?? '');
    syncExtensionsValid();
  }, [req, syncExtensionsValid]);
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
  const buildResult = (resolvedCwd: string): NewWorkspace => {
    const out: NewWorkspace = { ...(req.pickMachine ? { m } : {}), cwd: resolvedCwd, label: label.trim() };
    // Offered first next time, on this machine (and the machine first, for a new one).
    if (resolvedCwd) rememberDir(m, resolvedCwd);
    if (!edit) rememberWorkspaceMachine(m);
    const prefix = `${reqIdRef.current}:`;
    const commits: Array<{ pluginId: string; commit: NonNullable<WorkspaceDialogExtensionHandle['commit']> }> = [];
    for (const [k, entry] of handlesRef.current) {
      if (k.startsWith(prefix) && typeof entry.handle.commit === 'function') {
        commits.push({ pluginId: entry.pluginId, commit: entry.handle.commit });
      }
    }
    if (commits.length) {
      out.commitExtensions = async (targetM: string, workspaceId: string) => {
        for (const { pluginId, commit } of commits) {
          try {
            await commit(targetM, workspaceId);
          } catch (err) {
            console.warn(`plugin ${pluginId}: workspaceDialogSections.commit`, err);
            recordPluginError(pluginId, err, 'workspaceDialogSections.commit');
          }
        }
      };
    }
    return out;
  };
  const submit = async () => {
    const prefix = `${reqIdRef.current}:`;
    for (const [k, entry] of handlesRef.current) {
      if (k.startsWith(prefix) && entry.handle.valid === false) return;
    }
    const path = typed;
    // A workspace without a directory follows its focused pane.
    if (!path) return done(buildResult(''));
    try {
      done(buildResult(await resolveFolder(m, path)));
    } catch (err) {
      setFailed({ path, problem: problemOf(err) });
    }
  };

  const submitRef = useRef(submit);
  submitRef.current = submit;
  const doneRef = useRef(done);
  doneRef.current = done;
  const onExtensionSubmit = useCallback(() => void submitRef.current(), []);
  const onExtensionCancel = useCallback(() => doneRef.current(undefined), []);

  return (
    <Frame title={t(edit ? 'editWorkspace.title' : 'newWorkspace.title', { machine })} onCancel={() => done(undefined)}>
      <div className="dialog-body form">
        {choices.length > 1 && choices.includes(m) && (
          <label>
            <span>{t('newWorkspace.machine')}</span>
            <Select
              aria-label={t('newWorkspace.machine')}
              items={choices.map((id) => ({ value: id, label: machineLabels[id] ?? id }))}
              value={m}
              onChange={(next) => {
                if (next === m) return;
                // The folder starts where it would on that machine, unless one was typed.
                if (!cwdTouched && req.pickMachine) setCwd(req.pickMachine(next));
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
              setCwdTouched(true);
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
            onKeyDown={(e) => e.key === 'Enter' && submit()}
          />
        </label>
        {sections.map(({ plugin, section }) => {
          const sectionKey = `${reqId}:${plugin.id}:${section.id}`;
          return (
            <WorkspaceDialogSectionSlot
              key={sectionKey}
              sectionKey={sectionKey}
              plugin={plugin}
              section={section}
              m={m}
              workspaceId={req.edit?.id}
              viewOnly={viewOnly}
              onHandle={handleExtensionState}
              onRelease={releaseExtensionState}
              onSubmit={onExtensionSubmit}
              onCancel={onExtensionCancel}
            />
          );
        })}
        <div className="muted small">
          {t(edit ? 'editWorkspace.hint' : recent.length ? 'newWorkspace.hintRecent' : 'newWorkspace.hint')}
        </div>
      </div>
      <div className="dialog-actions">
        <button onClick={() => done(undefined)}>{t('dialog.cancel')}</button>
        <button className="primary" disabled={!!problem || !extensionsValid} onClick={submit}>
          {t(edit ? 'editWorkspace.save' : 'newWorkspace.create')}
        </button>
      </div>
    </Frame>
  );
}

/** Chooses entries of a directory of a machine to download: several can be
 * checked, directories entered and left; one download takes them all (the
 * hub zips directories and several entries). */
function DownloadDialog({ req }: { req: Extract<DialogRequest, { kind: 'download' }> }) {
  const machine = useStore((s) => s.machines[req.m]?.label ?? req.m);
  const home = useStore((s) => s.machines[req.m]?.info?.home);
  const [dir, setDir] = useState(req.dir);
  const folder = useFolder(req.m, dir);
  const list = folder.entries && folder;
  const error = folder.error ? t('download.listFailed', { dir, error: folder.error }) : '';
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState('');
  // The entry checked or unchecked last, where a Shift-click's range starts.
  const anchor = useRef<string>(undefined);

  // Another folder starts with nothing checked and no filter.
  useEffect(() => {
    setChecked(new Set());
    setQuery('');
    anchor.current = undefined;
  }, [dir, req.m]);

  const done = () => {
    closeDialog(req);
    req.resolve(undefined);
  };
  const path = folder.path;
  const full = (name: string) => join(path.replace(/(.)\/$/, '$1'), name);
  const entries = list?.entries ?? [];
  // The entries the filter shows, with the characters it matched.
  const shown = entries.flatMap((e) => {
    const m = match(query, e.name);
    return m ? [{ e, ranges: m.ranges }] : [];
  });
  /** Checks or unchecks an entry; with Shift, every entry shown from the
   * one checked or unchecked last, alike. */
  const toggle = (name: string, shift = false) =>
    setChecked((c) => {
      const next = new Set(c);
      const on = !c.has(name);
      const names = shown.map((x) => x.e.name);
      const from = shift && anchor.current && names.includes(anchor.current) ? anchor.current : name;
      for (const n of rangeOf(names, from, name)) {
        if (on) next.add(n);
        else next.delete(n);
      }
      anchor.current = name;
      return next;
    });
  const all = shown.length > 0 && shown.every((x) => checked.has(x.e.name));
  const some = shown.some((x) => checked.has(x.e.name));
  const setShown = (on: boolean) =>
    setChecked((c) => {
      const next = new Set(c);
      for (const x of shown) {
        if (on) next.add(x.e.name);
        else next.delete(x.e.name);
      }
      return next;
    });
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
          role="listbox"
          aria-multiselectable="true"
          aria-label={path}
          onKeyDown={(e) => {
            const row = (e.target as HTMLElement).closest<HTMLElement>('[data-dir]');
            const k = folderKey(e.nativeEvent);
            if (k === 'up') setDir(parentOf(path));
            else if (k === 'into' && row?.dataset.dir) setDir(full(row.dataset.dir));
            else return;
            e.preventDefault();
          }}
        >
          {shown.length > 0 && (
            <label className="download-row download-all">
              <input
                type="checkbox"
                checked={all}
                ref={(el) => {
                  if (el) el.indeterminate = some && !all;
                }}
                onChange={() => setShown(!all)}
              />
              <span>{t(query ? 'download.selectShown' : 'download.selectAll')}</span>
            </label>
          )}
          {shown.map(({ e, ranges }) => (
            <div
              key={e.name}
              role="option"
              aria-selected={checked.has(e.name)}
              className={`download-row ${checked.has(e.name) ? 'sel' : ''}`}
              title={e.name}
              data-dir={e.is_dir ? e.name : undefined}
              onDoubleClick={() => e.is_dir && setDir(full(e.name))}
            >
              <input
                type="checkbox"
                checked={checked.has(e.name)}
                aria-label={e.name}
                // React reports a checkbox's change from its click, which knows Shift.
                onChange={(ev) => toggle(e.name, (ev.nativeEvent as MouseEvent).shiftKey)}
              />
              {e.is_dir ? <Folder /> : <File />}
              {e.is_dir ? (
                <button className="link download-name ellipsis" onClick={() => setDir(full(e.name))}>
                  <Highlight text={e.name} ranges={ranges} />
                </button>
              ) : (
                <span className="download-name ellipsis" onClick={(ev) => toggle(e.name, ev.shiftKey)}>
                  <Highlight text={e.name} ranges={ranges} />
                </span>
              )}
              <span className="muted small">{e.is_dir ? '' : formatSize(e.size)}</span>
            </div>
          ))}
          {!list && !error && <div className="muted small">{t('download.loading')}</div>}
          {list && entries.length === 0 && <div className="muted small">{t('download.empty')}</div>}
          {entries.length > 0 && shown.length === 0 && <div className="muted small">{t('download.noMatch')}</div>}
          {error && <div className="error small">{error}</div>}
        </div>
        <div className="muted small">{t('download.hint')}</div>
      </div>
      <div className="dialog-actions">
        <span className="muted small spacer">{checked.size > 0 && t('download.selected', { n: checked.size })}</span>
        {checked.size > 0 && (
          <button type="button" className="ghost" onClick={() => setChecked(new Set())}>
            {t('download.clear')}
          </button>
        )}
        <button onClick={done}>{t('dialog.cancel')}</button>
        <button className="primary" disabled={checked.size === 0} onClick={download}>
          {t('download.button')}
        </button>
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
  const submit = async () => {
    if (!nameOk) return;
    try {
      done(join(await resolveFolder(req.m, typed || '~'), trimmed));
    } catch (err) {
      setFailed({ path: typed, problem: problemOf(err) });
    }
  };

  return (
    <Frame title={t('saveAs.title', { machine })} onCancel={() => done(undefined)}>
      <div className="dialog-body form" data-form="save-as">
        <label>
          <span>{t('saveAs.name')}</span>
          <input
            ref={nameRef}
            spellCheck={false}
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && void submit()}
          />
        </label>
        {trimmed && !nameOk && <div className="error small">{t('saveAs.badName')}</div>}
        {nameOk && there && <div className="muted small">{t('saveAs.there', { name: trimmed })}</div>}
        <label>
          <span>{t('saveAs.folder')}</span>
          <PathInput m={req.m} value={dirText} onChange={setDirText} onEnter={() => void submit()} />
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
                title={e.name}
                onClick={() => (e.is_dir ? go(join(folder.path, e.name)) : setName(e.name))}
              >
                <FileIcon name={e.name} kind={e.is_dir ? 'dir' : 'file'} />
                <span className="ellipsis">{e.name}</span>
              </button>
            ))}
            {!folder.entries && !folder.error && <div className="muted small pad">{t('saveAs.loading')}</div>}
            {folder.entries && entries.length === 0 && <div className="muted small pad">{t('saveAs.empty')}</div>}
            {folder.error && <div className="error small pad">{folder.error}</div>}
          </div>
        </div>
      </div>
      <div className="dialog-actions">
        <button onClick={() => done(undefined)}>{t('dialog.cancel')}</button>
        <button className="primary" disabled={!nameOk || !!check?.problem} onClick={() => void submit()}>
          {t('saveAs.save')}
        </button>
      </div>
    </Frame>
  );
}
