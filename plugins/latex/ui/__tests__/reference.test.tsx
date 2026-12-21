// @vitest-environment jsdom
import { dispatchInput } from '@workspace/ui/testing/input';
import { afterEach, it, expect, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import * as api from '@host/http';
import * as files from '@host/files';
import type { EditorSnapshot, FileEditorApi } from '../../../../renderer/src/plugin-host/platform';
import { Bibliography } from '../Bibliography';
import { hasKey } from '../model';
import { addition, Reference } from '../Reference';

const record = { purpose: 'doi', id: '10.1234/paper', title: 'Sample', authors: ['A Author'], year: '2026' } as const;
const snapshot: EditorSnapshot = {
  machine: 'a',
  path: '/project/refs.bib',
  pane: 'p',
  text: '@book{\nExisting, title={Private}}',
  start: 0,
  end: 0,
  readOnly: false,
  version: 1,
};
const host = document.createElement('div');
const input = async (i: number, value: string) =>
  act(async () => {
    const el = host.querySelectorAll('input')[i];
    dispatchInput(el, value);
  });
const click = async (i: number) => act(async () => host.querySelectorAll('button')[i].click());
afterEach(() => {
  vi.restoreAllMocks();
});

it('keeps metadata as plain BibTeX data, refusing duplicate and unsafe keys', () => {
  const unsafe = { ...record, authors: ['% # $'], title: '}\\input{unsafe}^^41\n{A & B}' };
  expect(addition('', 'invalid}', unsafe)).toBeUndefined();
  const change = addition('', 'ok', unsafe)!;
  expect(change).not.toContain('\\input');
  expect(change).not.toContain('^^');
  expect(change).toContain('\\% \\# \\$');
  expect(change).toContain('A \\& B');
  expect(hasKey(snapshot.text, 'existing')).toBe(true);
  expect(hasKey('@book(other, title={yes})', 'oth')).toBe(false);
});

it('sends only the identifier and applies the reviewed delta as one version-checked edit', async () => {
  const root = createRoot(host);
  const replace = vi.fn(() => true);
  const editor = { replace, currentVersion: () => true } as unknown as FileEditorApi;
  const request = vi.spyOn(api, 'request').mockResolvedValue(Response.json(record));
  try {
    await act(async () => root.render(<Reference snapshot={snapshot} editor={editor} />));
    expect(request).not.toHaveBeenCalled();
    await input(0, 'doi: 10.1234/Paper');
    await click(0);
    expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toEqual({ purpose: 'doi', id: '10.1234/Paper' });
    expect(host.querySelector('pre')?.textContent).toContain('Sample');
    await input(1, 'existing');
    await click(1);
    expect(replace).not.toHaveBeenCalled();
    await input(1, 'newKey');
    const delta = host.querySelector('pre')!.textContent;
    await click(1);
    expect(replace).toHaveBeenCalledExactlyOnceWith(snapshot, snapshot.text.length, snapshot.text.length, delta);
  } finally {
    await act(async () => root.unmount());
  }
});

it('changing documents cancels the lookup and ignores late replies', async () => {
  const root = createRoot(host);
  let finish!: (r: Response) => void;
  const req = vi.spyOn(api, 'request').mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const editor = { currentVersion: () => true } as unknown as FileEditorApi;
  try {
    const show = (s: EditorSnapshot) => act(async () => root.render(<Reference key={s.path} snapshot={s} editor={editor} />));
    await show(snapshot);
    await input(0, record.id);
    await click(0);
    await show({ ...snapshot, path: '/next.bib' });
    expect(req.mock.calls[0][1]?.signal?.aborted).toBe(true);
    await act(async () => finish(Response.json(record)));
    expect(host.querySelector('pre')).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});

it('combines unsaved bibliographies and retires citation buttons on a sibling edit', async () => {
  const root = createRoot(host);
  const replace = vi.fn(() => true);
  const stop = vi.fn();
  const changes = new Map<string, () => void>();
  const editor = {
    currentVersion: () => true,
    replace,
    projectInput: (_: EditorSnapshot, name: string) => ({
      text: name === 'one.bib' ? '@book{\nA, title={First}}' : '@book{a, title={Other}}\n@misc{B,}',
      valid: () => true,
      subscribe: (fn: () => void) => {
        changes.set(name, fn);
        return stop;
      },
    }),
  } as unknown as FileEditorApi;
  const source = { ...snapshot, path: '/project/paper.tex', text: 'draft', start: 1, end: 3 };
  try {
    await act(async () => root.render(<Bibliography editor={editor} snapshot={source} names={['one.bib', 'two.bib']} />));
    expect(changes.size).toBe(0);
    await click(1);
    expect(changes.size).toBe(2);
    const buttons = host.querySelectorAll('button');
    expect(buttons[2].disabled).toBe(true);
    expect(buttons[2].textContent).toContain('one.bib');
    expect(buttons[2].textContent).toContain('two.bib');
    await click(3);
    expect(replace).toHaveBeenCalledExactlyOnceWith(source, 1, 3, '\\cite{B}');
    await act(async () => changes.get('one.bib')!());
    expect(stop).toHaveBeenCalledTimes(2);
    expect(host.querySelector('input')).toBeNull();
    expect(host.textContent).toContain('Load the keys again');
  } finally {
    await act(async () => root.unmount());
  }
});

it('does not offer a partial index after a failed or cancelled sibling read', async () => {
  const root = createRoot(host);
  const editor = { currentVersion: () => true } as unknown as FileEditorApi;
  const data = new TextEncoder().encode('@book{ok,}');
  let finish!: (v: Uint8Array) => void;
  const read = vi
    .spyOn(files, 'readFileHead')
    .mockResolvedValueOnce(data)
    .mockResolvedValueOnce(undefined)
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
  try {
    await act(async () =>
      root.render(<Bibliography editor={editor} snapshot={{ ...snapshot, path: '/project/paper.tex' }} names={['one.bib', 'two.bib']} />),
    );
    await click(0);
    expect(host.querySelector('input')).toBeNull();
    expect(host.textContent).toContain('UTF-8');
    await click(0);
    await click(2);
    expect(read.mock.calls[2][3]?.aborted).toBe(true);
    await act(async () => finish(data));
    expect(read).toHaveBeenCalledTimes(3);
    expect(host.querySelector('input')).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});
