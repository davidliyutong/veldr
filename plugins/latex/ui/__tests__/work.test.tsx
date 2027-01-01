// @vitest-environment jsdom
import { dispatchInput } from '@workspace/ui/testing/input';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTestRoot } from '@test/teardown';
import { useDialog } from '@workspace/ui/dialogState';
import { resetTasks, tasks } from '@workspace/ui/tasks';
import * as api from '@host/http';
import * as files from '@host/files';
import { evidence } from '@host/diagnosticEvidence';
import { t } from '@host/i18n';
import type { EditorSnapshot, FileEditorApi, PdfViewerProps } from '../../../../renderer/src/plugin-host/platform';
import type { ToolReport } from '../../shared/contract.ts';
import { FileEditorService, PdfViewerService, serviceRegistry } from '../../../../renderer/src/plugin-host/platform';
import { useStore } from '../../../../renderer/src/state/store';
import type { MachineState } from '../../../../renderer/src/lib/machine';
import LatexPanel from '../index';
import { Compilation } from '../Compilation';
import { Reference } from '../Reference';
import { Bibliography } from '../Bibliography';
import { resetLatexWork } from '../work';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function machine(id: string): MachineState {
  return {
    id,
    label: id,
    kind: 'ssh',
    target: id,
    status: 'ready',
    enabled: true,
    updated_at: 0,
  };
}

const texSnapshot: EditorSnapshot = {
  machine: 'm1',
  path: '/papers/main.tex',
  pane: 'p1',
  text: '\\documentclass{article}\n\\begin{document}Hello\\end{document}',
  start: 0,
  end: 0,
  readOnly: false,
  version: 1,
};

const bibSnapshot: EditorSnapshot = {
  machine: 'm1',
  path: '/papers/refs.bib',
  pane: 'p2',
  text: '@book{existing, title={Old}}',
  start: 0,
  end: 0,
  readOnly: false,
  version: 1,
};

const toolsReport: ToolReport = {
  compiler: true,
  graphics: true,
  available: ['pdflatex'],
};
const fakePdfBase64 = btoa('%PDF-1.4\n');

function createFakeEditor(initial: EditorSnapshot) {
  let current = initial;
  const listeners = new Set<(event: 'content' | 'focus' | 'saved' | 'selection') => void>();
  const scope = { machine: initial.machine, root: '/papers' };
  const editor: FileEditorApi & { update(next: EditorSnapshot): void } = {
    current: () => current,
    subscribe: (fn) => {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    captureProject: () => scope,
    currentVersion: (s) => s.path === current.path && s.version === current.version,
    projectInput: () => undefined,
    onProjectInput: () => () => {},
    reveal: () => true,
    replace: () => true,
    save: async () => true,
    update(next) {
      current = next;
      for (const fn of [...listeners]) fn('content');
    },
  };
  return editor;
}

describe('LaTeX Studio workOwner persistence across sidebar hide/reopen', () => {
  const ui = withTestRoot();

  beforeEach(() => {
    resetLatexWork();
    resetTasks();
    useDialog.setState({ current: undefined });
    useStore.setState({
      connected: true,
      machines: { m1: machine('m1'), m2: machine('m2') },
      toasts: [],
    });
    serviceRegistry.provide(PdfViewerService, {
      PdfView: ({ title, version }: PdfViewerProps) => <div data-pdf-preview={version}>{title}</div>,
    });
  });

  afterEach(async () => {
    await act(async () => ui.unmount());
    evidence.setEnabled(false);
    resetLatexWork();
    resetTasks();
    useDialog.setState({ current: undefined });
    useStore.setState({ toasts: [] });
    vi.restoreAllMocks();
  });

  it('keeps compilation running across sidebar unmount, moves progress to background, and retains PDF preview and log on remount', async () => {
    const editor = createFakeEditor(texSnapshot);
    const compileGate = deferred<Response>();
    let compileSignal: AbortSignal | undefined;

    vi.spyOn(api, 'request').mockImplementation((url, init) => {
      if (String(url).endsWith('/compile')) {
        compileSignal = init?.signal ?? undefined;
        return compileGate.promise;
      }
      return Promise.reject(new Error('unexpected url: ' + url));
    });

    evidence.setEnabled(true);
    evidence.clear();

    await ui.renderAsync(<Compilation snapshot={texSnapshot} editor={editor} tools={toolsReport} />);
    await act(async () => ui.host.querySelector('button')!.click());

    // Approve build confirmation dialog.
    const ask = useDialog.getState().current;
    expect(ask?.kind).toBe('confirm');
    await act(async () => {
      if (ask?.kind === 'confirm') ask.resolve(true);
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(compileSignal?.aborted).toBe(false);
    expect(tasks()).toHaveLength(1);
    expect(tasks()[0]!.background).toBe(false);

    // Hide/switch right sidebar -> unmounts Compilation. MUST NOT abort!
    await act(async () => ui.unmount());
    expect(compileSignal?.aborted).toBe(false);
    expect(tasks()).toHaveLength(1);
    expect(tasks()[0]!.background).toBe(true);
    expect(evidence.snapshot().steps.some((s) => s.reason === 'view-closed')).toBe(false);

    // Server returns compiled PDF + log while sidebar is hidden.
    await act(async () => {
      compileGate.resolve(
        Response.json({
          version: 'build-42',
          pdf: fakePdfBase64,
          log: 'Output written on main.pdf',
          locations: [],
        }),
      );
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(tasks()).toHaveLength(0);

    // Reopen sidebar -> preview and log appear immediately!
    await ui.renderAsync(<Compilation snapshot={texSnapshot} editor={editor} tools={toolsReport} />);
    expect(ui.host.querySelector('[data-pdf-preview="build-42"]')).not.toBeNull();
    expect(ui.host.textContent).toContain('Output written on main.pdf');

    // Explicit Close PDF preview clears the retained preview.
    const closeBtn = [...ui.host.querySelectorAll('button')].find((b) => b.textContent === t('latex.close'))!;
    await act(async () => closeBtn.click());
    expect(ui.host.querySelector('[data-pdf-preview]')).toBeNull();
  });

  it('toasts compilation failure while sidebar is hidden and retains compiler log on remount', async () => {
    const editor = createFakeEditor(texSnapshot);
    const compileGate = deferred<Response>();

    vi.spyOn(api, 'request').mockReturnValue(compileGate.promise);

    await ui.renderAsync(<Compilation snapshot={texSnapshot} editor={editor} tools={toolsReport} />);
    await act(async () => ui.host.querySelector('button')!.click());
    const ask = useDialog.getState().current;
    await act(async () => {
      if (ask?.kind === 'confirm') ask.resolve(true);
      await new Promise((r) => setTimeout(r, 0));
    });

    // Hide sidebar before compiler responds with a build failure (no pdf).
    await act(async () => ui.unmount());
    await act(async () => {
      compileGate.resolve(
        Response.json({
          version: 'fail-1',
          log: '! Undefined control sequence.',
          locations: [],
        }),
      );
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(useStore.getState().toasts).toContainEqual(expect.objectContaining({ msg: t('latex.failed'), kind: 'error' }));

    // Reopening sidebar shows both the failure message and compiler log.
    await ui.renderAsync(<Compilation snapshot={texSnapshot} editor={editor} tools={toolsReport} />);
    expect(ui.host.textContent).toContain(t('latex.failed'));
    expect(ui.host.textContent).toContain('Undefined control sequence');
  });

  it('cancels compilation on explicit user cancel (via status bar task) and on source edit while hidden', async () => {
    const editor = createFakeEditor(texSnapshot);
    const gates: Array<ReturnType<typeof deferred<Response>>> = [];
    const signals: AbortSignal[] = [];

    vi.spyOn(api, 'request').mockImplementation((_, init) => {
      signals.push(init!.signal!);
      const g = deferred<Response>();
      gates.push(g);
      return g.promise;
    });

    evidence.setEnabled(true);
    evidence.clear();

    // 1. Cancel from status bar task while sidebar is hidden.
    await ui.renderAsync(<Compilation snapshot={texSnapshot} editor={editor} tools={toolsReport} />);
    await act(async () => ui.host.querySelector('button')!.click());
    const ask1 = useDialog.getState().current;
    await act(async () => {
      if (ask1?.kind === 'confirm') ask1.resolve(true);
      await new Promise((r) => setTimeout(r, 0));
    });
    await act(async () => ui.unmount());
    expect(tasks()).toHaveLength(1);

    await act(async () => {
      await tasks()[0]!.cancel!.run();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(signals[0]!.aborted).toBe(true);
    expect(tasks()).toHaveLength(0);
    expect(evidence.snapshot().steps.some((s) => s.phase === 'cancelled' && s.reason === 'user')).toBe(true);

    // 2. Source edit while sidebar is hidden cancels with inputs-changed.
    await ui.renderAsync(<Compilation snapshot={texSnapshot} editor={editor} tools={toolsReport} />);
    await act(async () => ui.host.querySelector('button')!.click());
    const ask2 = useDialog.getState().current;
    await act(async () => {
      if (ask2?.kind === 'confirm') ask2.resolve(true);
      await new Promise((r) => setTimeout(r, 0));
    });
    await act(async () => ui.unmount());
    expect(signals[1]!.aborted).toBe(false);

    await act(async () => {
      editor.update({
        ...texSnapshot,
        text: texSnapshot.text + '\nedit',
        version: 2,
      });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(signals[1]!.aborted).toBe(true);
    expect(evidence.snapshot().steps.some((s) => s.phase === 'cancelled' && s.reason === 'inputs-changed')).toBe(true);
  });

  it('retains tools check, reference lookup, and bibliography read across sidebar unmount and toasts hidden failures', async () => {
    const editor = createFakeEditor(texSnapshot);
    serviceRegistry.provide(FileEditorService, editor);

    // 1. Tools check survives unmount and retains ToolReport on reopen.
    const toolsGate = deferred<Response>();
    let toolsSignal: AbortSignal | undefined;
    vi.spyOn(api, 'request').mockImplementation((url, init) => {
      if (String(url).endsWith('/tools')) {
        toolsSignal = init?.signal ?? undefined;
        return toolsGate.promise;
      }
      return Promise.reject(new Error('unexpected: ' + url));
    });

    await ui.renderAsync(<LatexPanel />);
    const checkBtn = [...ui.host.querySelectorAll('button')].find((b) => b.textContent === t('latex.check'))!;
    await act(async () => checkBtn.click());
    expect(toolsSignal?.aborted).toBe(false);
    await act(async () => ui.unmount());
    expect(toolsSignal?.aborted).toBe(false);

    await act(async () => {
      toolsGate.resolve(Response.json(toolsReport));
      await new Promise((r) => setTimeout(r, 0));
    });

    await ui.renderAsync(<LatexPanel />);
    expect(ui.host.textContent).toContain('pdflatex');
    expect([...ui.host.querySelectorAll('button')].some((b) => b.textContent === t('latex.compile'))).toBe(true);
    await act(async () => ui.unmount());

    // 2. Reference lookup survives unmount -> settles -> shows BibTeX on remount; failure while hidden toasts.
    const bibEditor = createFakeEditor(bibSnapshot);
    const refGate = deferred<Response>();
    let refSignal: AbortSignal | undefined;
    vi.restoreAllMocks();
    vi.spyOn(api, 'request').mockImplementation((url, init) => {
      if (String(url).endsWith('/reference')) {
        refSignal = init?.signal ?? undefined;
        return refGate.promise;
      }
      return Promise.reject(new Error('unexpected: ' + url));
    });

    await ui.renderAsync(<Reference snapshot={bibSnapshot} editor={bibEditor} />);
    await act(async () => dispatchInput(ui.host.querySelector('input')!, '10.1234/paper'));
    await act(async () => ui.host.querySelector('button')!.click());
    expect(refSignal?.aborted).toBe(false);

    await act(async () => ui.unmount());
    expect(refSignal?.aborted).toBe(false);

    await act(async () => {
      refGate.resolve(
        Response.json({
          purpose: 'doi',
          id: '10.1234/paper',
          title: 'Persisted Paper',
          authors: ['A'],
          year: '2026',
        }),
      );
      await new Promise((r) => setTimeout(r, 0));
    });

    await ui.renderAsync(<Reference snapshot={bibSnapshot} editor={bibEditor} />);
    expect(ui.host.querySelector('pre')?.textContent).toContain('Persisted Paper');
    await act(async () => ui.unmount());

    // 3. Bibliography failure while hidden emits error toast and shows error on remount.
    const bibGate = deferred<Uint8Array | undefined>();
    let bibReadSignal: AbortSignal | undefined;
    vi.spyOn(files, 'readFileHead').mockImplementation((_m, _p, _max, sig) => {
      bibReadSignal = sig;
      return bibGate.promise;
    });

    await ui.renderAsync(<Bibliography editor={editor} snapshot={texSnapshot} names={['refs.bib']} />);
    await act(async () => ui.host.querySelectorAll('button')[0]!.click());
    expect(bibReadSignal?.aborted).toBe(false);

    await act(async () => ui.unmount());
    expect(bibReadSignal?.aborted).toBe(false);

    await act(async () => {
      bibGate.resolve(undefined);
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(useStore.getState().toasts).toContainEqual(expect.objectContaining({ msg: t('latex.badBib'), kind: 'error' }));

    await ui.renderAsync(<Bibliography editor={editor} snapshot={texSnapshot} names={['refs.bib']} />);
    expect(ui.host.textContent).toContain(t('latex.badBib'));
  });
});
