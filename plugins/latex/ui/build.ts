import { sameFileVersion, type FileVersion } from '@host/files';
import { projectText } from './projectInput';
import { answer, jsonInit, request } from '@host/http';
import type { EditorProject, EditorSnapshot, FileEditorApi, FileWatchApi, PdfPoint } from '@host/services';
import { MAX_SOURCE, MAX_TEXT, MAX_FILES, MAX_GRAPHICS, inputs } from '../shared/contract.ts';

export interface Location {
  file: string;
  line: number;
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface Build {
  execution?: unknown;
  graphics?: (FileVersion & { name: string })[];
  version: string;
  log: string;
  error?: { file: string; line: number; message: string };
  pdf?: string;
  locations: Location[];
}

export interface BuildTarget {
  scope: EditorProject;
  main: string;
}
export interface Project extends BuildTarget {
  files: Map<string, string>;
}

export const pathOf = ({ scope: { root } }: BuildTarget, name: string) => (root === '/' ? '/' + name : root + '/' + name);
export function sourceOf(project: Project, snapshot: EditorSnapshot) {
  if (project.scope.machine !== snapshot.machine) return;
  for (const file of project.files.keys()) if (pathOf(project, file) === snapshot.path) return file;
}

/** Only literal TeX input commands are collected. A macro or absolute
 * path gets no access to additional files in the compiler workspace. */
export function references(text: string) {
  return inputs(text).sources;
}

export function projectFrom(s: EditorSnapshot, editor: FileEditorApi): BuildTarget | undefined {
  const scope = editor.captureProject(s);
  return scope && { scope, main: s.path.slice(s.path.lastIndexOf('/') + 1) };
}

async function post<T>(machine: string, action: string, body: unknown, signal: AbortSignal, headers?: Record<string, string>): Promise<T> {
  signal.throwIfAborted();
  const response = await request('/api/m/' + encodeURIComponent(machine) + '/p/latex/' + action, {
    ...jsonInit('POST', body, headers),
    signal,
  });
  return answer<T>(response);
}

export class GraphicsUnavailable extends Error {}
export class InputLimit extends Error {}
export class WatchUnavailable extends Error {}
export class DetachedSource extends Error {}

/** A build owns its listeners through the lifetime of its preview.
 * Losing any input prevents the same output from becoming current again. */
export async function buildProject(
  snapshot: EditorSnapshot,
  editor: FileEditorApi,
  watch: Pick<FileWatchApi, 'followFile'> | undefined,
  signal: AbortSignal,
  stale: () => void,
  target = projectFrom(snapshot, editor),
  options?: { graphics: boolean; onCompile?: () => Record<string, string> },
) {
  if (!target || !editor.currentVersion(snapshot, target.scope)) throw new DetachedSource();
  // Keep only the confirmed entry point. Rebuild the graph from live
  // inputs even if a previous PDF for this entry is still visible.
  const project: Project = { scope: target.scope, main: target.main, files: new Map() };
  const { scope, main, files } = project;
  const { machine, root } = scope;
  const pending = new Set([main]);
  const graphics = new Set<string>();
  let bytes = 0;
  const valid = () => {
    if (!editor.currentVersion(snapshot, scope)) stale();
    signal.throwIfAborted();
  };
  for (const name of pending) {
    valid();
    const text = await projectText(
      snapshot,
      editor,
      name,
      signal,
      stale,
      async () => {
        if (!watch) throw new WatchUnavailable();
        const file = await post<FileVersion & { text: string }>(machine, 'source', { root, name }, signal);
        return {
          text: file.text,
          watch: () =>
            watch.followFile(
              machine,
              pathOf(project, name),
              (state) => {
                if (!state.exists || !sameFileVersion(file, state)) stale();
              },
              { notifyGone: true },
            ),
        };
      },
      scope,
    );
    valid();
    const size = new TextEncoder().encode(text).length;
    bytes += size;
    if (size > MAX_SOURCE || bytes > MAX_TEXT) throw new InputLimit();
    files.set(name, text);
    const refs = inputs(text);
    for (const asset of refs.graphics) {
      graphics.add(asset);
      if (graphics.size > MAX_GRAPHICS) throw new InputLimit();
    }
    for (const next of refs.sources) {
      pending.add(next);
      if (pending.size > MAX_FILES) throw new InputLimit();
    }
  }
  valid();
  if (!sourceOf(project, snapshot)) throw new DetachedSource();
  if (graphics.size && !options?.graphics) throw new GraphicsUnavailable();
  // Observe disk inputs before dispatch. The node reads graphics itself
  // and returns the exact file versions used in this build.
  const versions = new Map<string, FileVersion>();
  for (const name of graphics) {
    if (!watch) throw new WatchUnavailable();
    const stop = watch.followFile(
      machine,
      pathOf(project, name),
      (state) => {
        if (signal.aborted) return;
        const prior = versions.get(name);
        if (!state.exists || (prior && !sameFileVersion(state, prior))) return stale();
        versions.set(name, state);
      },
      { notifyGone: true },
    );
    if (signal.aborted) stop();
    else signal.addEventListener('abort', () => stop(), { once: true });
    valid();
  }
  const headers = options?.onCompile?.();
  const result = await post<Build>(
    machine,
    'compile',
    {
      main,
      ...(graphics.size ? { graphics: { root, names: [...graphics] } } : {}),
      files: [...files].map(([name, text]) => ({ name, text })),
    },
    signal,
    headers,
  );
  valid();
  if (graphics.size) {
    const receipts = new Map(result.graphics?.map((row) => [row.name, row]));
    for (const name of graphics) {
      const used = receipts.get(name),
        seen = versions.get(name);
      if (!used || (seen && !sameFileVersion(used, seen))) {
        stale();
        throw new DetachedSource();
      }
      versions.set(name, used);
    }
  }
  return { project, result };
}

export function toSource(rows: Location[], point: PdfPoint) {
  let found: Location | undefined;
  let distance = 18;
  for (const row of rows) {
    if (row.page !== point.page) continue;
    const dx = Math.max(row.x - point.x, 0, point.x - row.x - row.width);
    const dy = Math.max(row.y - point.y, 0, point.y - row.y - row.height);
    const d = Math.hypot(dx, dy);
    if (d < distance) {
      found = row;
      distance = d;
    }
  }
  return found;
}

export function toPreview(rows: Location[], file: string, snapshot: EditorSnapshot) {
  const line = snapshot.text.slice(0, snapshot.start).split('\n').length;
  return rows.find((r) => r.file === file && r.line === line);
}
