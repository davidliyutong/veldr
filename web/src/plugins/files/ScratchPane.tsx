// A scratchpad's pane (scratch.ts): quick notes in Monaco, Markdown, kept in
// this browser as they are typed. Its header says it is not saved to a
// machine yet; Save To (its button, or ⌘S/Ctrl+S) asks in place, under the
// button, on which machine, in which folder and under which name, writes
// the file there and turns the pane into that file's editor.
import { useEffect, useMemo, useRef, useState } from 'react';
import { Save, WrapText } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import type { PaneViewProps } from '../api';
import { APP_SLUG } from '../../brand';
import { folderProblemText, PathInput, problemOf, resolveFolder, typedFolder, useFolderCheck } from '../../components/PathInput';
import { t } from '../../i18n';
import { keyLabel } from '../../commands/keys';
import { join, tildePath } from '../../lib/paths';
import { useStore } from '../../state/store';
import { terms } from '../../state/terms';
import * as L from '../../workbench/layout';
import {
  Dropdown,
  InlineFormPopover,
  PaneHeaderActions,
  Tooltip,
  type ActionBarItem,
  type DropdownItem,
  type InlineFormField,
  type PopoverAnchor,
} from '../../ui';
import { createEditor, type CodeEditor, type Monaco } from '../monaco';
import { monacoFindKey, useMonacoFind } from '../monacoFind';
import { saveHandlers } from '../saveKey';
import { EDITOR_PRIORITY, SAVE_KEY } from './editor/EditorToolbar';
import { keepScratch, saveScratchTo, scratchFolder, scratchName, scratchText } from './scratch';
import { SCRATCH_KIND } from './view';
import { CursorStatus } from './CursorStatus';
import './files.css';

/** How long typing pauses before the text is kept. */
const KEEP_MS = 300;

/** The Save To button's mark in the header (its anchor). */
const SAVE_TO = 'files.scratch.saveTo';

/** Whether the pane is still the scratchpad in its machine's layout (not
 * closed, not saved into an editor). */
function stillScratch(m: string, pane: string): boolean {
  const layout = terms.layout(m);
  const leaf = layout && L.findLeaf(layout, pane);
  return !!leaf && L.isPluginLeaf(leaf) && leaf.view.kind === SCRATCH_KIND;
}

/** Whether a name can be a file's in a folder: no slash, not . or .., no
 * control characters. */
const fileNameOk = (name: string) => !!name && name !== '.' && name !== '..' && !/[/\x00-\x1f\x7f]/.test(name);

/** The Save To button of a pane's header, when it is drawn (not folded
 * into the header's "⋯"), else in the pane's own bar (under no header). */
function saveToButton(m: string, pane: string, root: HTMLElement | null): HTMLElement | undefined {
  const own = root?.querySelector<HTMLElement>(`[data-action="${SAVE_TO}"]`);
  if (own) return own;
  const header = [...document.querySelectorAll<HTMLElement>('.pane-header')].find((h) => h.dataset.m === m && h.dataset.pane === pane);
  return header?.querySelector<HTMLElement>(`[data-action="${SAVE_TO}"]`) ?? undefined;
}

export function ScratchPane({ m, pane, view, focused, shown = true }: PaneViewProps) {
  const id = view.id;
  const host = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const ed = useRef<{ editor: CodeEditor; monaco: Monaco }>(undefined);
  const [wrap, setWrap] = useState(true);
  /** Bumped when Monaco attaches (the cursor status follows it). */
  const [editorTick, setEditorTick] = useState(0);
  const [empty, setEmpty] = useState(() => !scratchText(m, id));
  const viewOnly = useStore((s) => s.viewOnly);
  const focusedRef = useRef(focused && shown);
  focusedRef.current = focused && shown;
  // Save To's form, under its button: where it opens, and what is chosen.
  const [saveAt, setSaveAt] = useState<PopoverAnchor>();

  // Saving takes what is typed now, not what was kept last.
  const flush = useRef<() => void>(() => {});
  /** Opens Save To under its button, or at the pane's top end while the
   * button is folded into the header's "⋯". */
  const openSaveTo = () => {
    flush.current();
    if (viewOnly || !scratchText(m, id)) return;
    const button = saveToButton(m, pane, root.current);
    if (button) return setSaveAt({ current: button });
    const r = root.current?.getBoundingClientRect();
    setSaveAt({ x: r ? r.right - 8 : 0, y: r ? r.top : 0 });
  };
  const openRef = useRef(openSaveTo);
  openRef.current = openSaveTo;
  const saveKeys = useMemo(() => saveHandlers(() => openRef.current()), []);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let created: { editor: CodeEditor; monaco: Monaco } | undefined;
    const subs: Array<{ dispose(): void }> = [];
    void (async () => {
      const el = host.current;
      if (!el) return;
      created = await createEditor(el, { wordWrap: 'on', readOnly: useStore.getState().viewOnly }, 'scratch');
      if (cancelled) {
        created.editor.dispose();
        return;
      }
      const { monaco, editor } = created;
      const model = monaco.editor.createModel(scratchText(m, id), 'markdown');
      editor.setModel(model);
      ed.current = created;
      setEditorTick((n) => n + 1);
      const keep = () => {
        clearTimeout(timer);
        timer = undefined;
        if (stillScratch(m, pane)) keepScratch(m, id, model.getValue());
      };
      flush.current = keep;
      subs.push(
        model.onDidChangeContent(() => {
          setEmpty(!model.getValueLength());
          clearTimeout(timer);
          timer = setTimeout(keep, KEEP_MS);
        }),
        editor.onKeyDown((e) => saveKeys.editor(e, monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS)),
      );
      // Alt+Z turns word wrap on and off, as in the file's editor.
      const wrapAction =
        monaco.KeyMod?.Alt && monaco.KeyCode?.KeyZ
          ? editor.addAction?.({
              id: `${APP_SLUG}.scratch.toggleWordWrap`,
              label: t('files.wordWrap'),
              keybindings: [monaco.KeyMod.Alt | monaco.KeyCode.KeyZ],
              run: () => setWrap((w) => !w),
            })
          : undefined;
      if (wrapAction) subs.push(wrapAction);
      if (focusedRef.current) editor.focus();
    })();
    return () => {
      cancelled = true;
      // What was typed last is kept, unless the pane went (closed, saved).
      if (timer !== undefined) flush.current();
      flush.current = () => {};
      for (const s of subs) s.dispose();
      const model = created?.editor.getModel();
      created?.editor.dispose();
      model?.dispose();
      ed.current = undefined;
    };
  }, [m, pane, id, saveKeys]);

  useEffect(() => {
    if (focused && shown) ed.current?.editor.focus();
  }, [focused, shown]);
  useEffect(() => ed.current?.editor.updateOptions({ wordWrap: wrap ? 'on' : 'off' }), [wrap]);
  useEffect(() => ed.current?.editor.updateOptions({ readOnly: viewOnly }), [viewOnly]);

  // Find and replace in the notes (the app's find bar, not Monaco's).
  const find = useMonacoFind({
    id: monacoFindKey(m, pane),
    container: host,
    source: () => (ed.current ? { monaco: ed.current.monaco, editors: [ed.current.editor] } : undefined),
    replace: !viewOnly,
    active: shown,
  });

  const items: ActionBarItem[] = [
    {
      id: 'files.wrap',
      label: t('files.wordWrap'),
      icon: WrapText,
      pressed: wrap,
      shortcut: keyLabel('alt+z'),
      priority: EDITOR_PRIORITY.wrap,
      onPress: () => setWrap(!wrap),
    },
  ];
  if (!viewOnly) {
    items.push({
      id: SAVE_TO,
      kind: 'text',
      label: t('files.scratch.save'),
      icon: Save,
      shortcut: SAVE_KEY(),
      priority: EDITOR_PRIORITY.save,
      disabledReason: empty ? { text: t('files.scratch.empty') } : undefined,
      onPress: openSaveTo,
    });
  }
  const status = (
    <Tooltip content={t('files.scratch.note')}>
      <span className="files-scratch-unsaved" data-scratch-unsaved="">
        {t('files.scratch.unsaved')}
      </span>
    </Tooltip>
  );

  return (
    <div
      ref={root}
      className="files-editor scratch-pane"
      data-autofocus
      tabIndex={-1}
      onMouseDown={() => !focused && terms.mutate(m, (l) => L.focusPane(l, pane))}
      onFocus={(e) => {
        if (e.target === e.currentTarget) ed.current?.editor.focus();
      }}
      onKeyDown={saveKeys.root}
    >
      <PaneHeaderActions config={{ status, actions: items }} label={t('pane.actions')} />
      <div className="files-editor-body">
        <div ref={host} className="files-editor-host" />
      </div>
      <CursorStatus ed={ed} active tick={editorTick} />
      {find}
      {saveAt && (
        <SaveTo
          m={m}
          id={id}
          anchor={saveAt}
          onClose={() => {
            setSaveAt(undefined);
            ed.current?.editor.focus();
          }}
        />
      )}
    </div>
  );
}

/** Save To, in place: the machine (when there are several), the folder (its
 * subfolders offered as it is typed) and the file's name; Enter saves. */
function SaveTo({ m, id, anchor, onClose }: { m: string; id: string; anchor: PopoverAnchor; onClose(): void }) {
  const machines = useStore(useShallow((s) => Object.values(s.machines).map((x) => `${x.id}\u0000${x.label}\u0000${x.status}`)));
  const home = useStore((s) => s.machines[m]?.info?.home);
  const [initial] = useState(() => ({ folder: tildePath(scratchFolder(m, id), home), name: scratchName(scratchText(m, id)) }));
  // What is typed, for the folder's completions and its check.
  const [typed, setTyped] = useState({ machine: m, folder: initial.folder });
  const check = useFolderCheck(typed.machine, typed.folder);
  const machineItems: DropdownItem[] = machines.map((row) => {
    const [value, label, status] = row.split('\u0000');
    return { value, label, ...(status === 'ready' ? {} : { disabledReason: 'offline' as const }) };
  });
  const fields: InlineFormField[] = [];
  if (machineItems.length > 1) {
    fields.push({
      name: 'machine',
      label: t('files.scratch.machine'),
      value: m,
      required: true,
      render: (c) => (
        <Dropdown
          aria-label={t('files.scratch.machine')}
          className="files-scratch-machine"
          items={machineItems}
          value={c.value}
          onChange={(v) => c.onChange(v)}
        />
      ),
    });
  }
  fields.push(
    {
      name: 'folder',
      label: t('saveAs.folder'),
      value: initial.folder,
      render: (c) => (
        <PathInput
          m={typed.machine}
          id={c.id}
          inputRef={c.inputRef}
          inputClassName={c.className}
          value={c.value}
          onChange={c.onChange}
          placeholder="~"
          readOnly={c.readOnly}
          aria-invalid={c['aria-invalid']}
          aria-describedby={c['aria-describedby']}
        />
      ),
      description: check?.problem ? (
        <span className="error">{folderProblemText(check.problem)}</span>
      ) : check?.resolved && check.resolved !== typedFolder(typed.folder) ? (
        t('newWorkspace.resolved', { path: check.resolved })
      ) : undefined,
    },
    {
      name: 'name',
      label: t('saveAs.name'),
      value: initial.name,
      required: true,
      validate: (v) => (fileNameOk(v.trim()) ? undefined : t('saveAs.badName')),
    },
  );
  return (
    <InlineFormPopover
      open
      anchor={anchor}
      placement="bottom end"
      label={t('files.scratch.saveTitle')}
      fields={fields}
      submitLabel={t('saveAs.save')}
      onChange={(v) => setTyped({ machine: v.machine || m, folder: v.folder ?? '' })}
      onSubmit={async (v) => {
        const to = v.machine || m;
        let dir: string;
        try {
          dir = await resolveFolder(to, v.folder || '~');
        } catch (e) {
          throw new Error(folderProblemText(problemOf(e)));
        }
        onClose();
        await saveScratchTo(m, id, { m: to, path: join(dir, v.name.trim()) });
      }}
      onCancel={onClose}
    />
  );
}
