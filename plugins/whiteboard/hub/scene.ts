// A board's scene as its live session holds it: the elements by id, the
// scene settings, the images, and the exact size of what a write stores, so
// a stroke that would take the board past the limit is refused before it is
// applied rather than when it is written (by then it may be acknowledged).
import { SCENE_APP_STATE_KEYS, type BoardFile } from '../shared/contract.ts';
import { isSplitBoardFile, type WhiteboardData } from './types.ts';

type Element = Record<string, unknown> & { id: string };

const utf8Length = (text: string) => Buffer.byteLength(text, 'utf8');

const MAX_ID_CHARS = 256;

/** An element of a stroke: an object with an id. */
export function isElement(v: unknown): v is Element {
  return (
    !!v &&
    typeof v === 'object' &&
    !Array.isArray(v) &&
    typeof (v as Element).id === 'string' &&
    (v as Element).id.length > 0 &&
    (v as Element).id.length <= MAX_ID_CHARS
  );
}

/** The scene settings of a stroke, without what a board does not keep. */
export function sceneAppState(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of SCENE_APP_STATE_KEYS) {
    const value = (raw as Record<string, unknown>)[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

const fileIdOf = (el: Element): string | undefined => (typeof el.fileId === 'string' && el.fileId ? el.fileId : undefined);

/** Orders elements as Excalidraw does (by fractional index, then id);
 * elements without an index keep their place among each other. */
function byIndex(a: Element, b: Element): number {
  if (typeof a.index !== 'string' || typeof b.index !== 'string') return 0;
  if (a.index !== b.index) return a.index < b.index ? -1 : 1;
  return a.id < b.id ? -1 : 1;
}

type ApplyResult = { readonly ok: true } | { readonly ok: false; readonly bytes: number };

export interface SceneSavePayload {
  readonly data: WhiteboardData;
  /** Referenced file IDs already persisted on disk and omitted from data.files. */
  readonly unchangedFiles: readonly string[];
  /** Complete set of file IDs that exist in storage once this save commits. */
  readonly persistedFiles: readonly string[];
}

export class LiveScene {
  /** The elements not deleted, in the order they were first stored or drawn. */
  readonly #elements = new Map<string, Element>();
  readonly #sizes = new Map<string, number>();
  #elementBytes = 0;
  #appState: Record<string, unknown>;
  /** What else the stored scene held at its top level, kept as it was. */
  readonly #extra: Record<string, unknown>;
  /** Every image the session knows, referenced or not: its JSON's size. */
  readonly #files = new Map<string, { data: BoardFile; bytes: number; split: boolean }>();
  /** File IDs known to be persisted in storage (omitted from repeat autosaves). */
  readonly #persistedFileIds = new Set<string>();
  /** How many elements reference each image. */
  readonly #refs = new Map<string, number>();
  readonly #max: number;

  constructor(data: WhiteboardData, maxBytes: number) {
    const { elements, appState, files, ...extra } = data;
    this.#extra = extra;
    this.#appState = { ...appState };
    this.#max = maxBytes;
    for (const [id, file] of Object.entries(files ?? {})) {
      if (file && typeof file === 'object') {
        const split = isSplitBoardFile(id, file);
        this.#files.set(id, { data: file as BoardFile, bytes: utf8Length(JSON.stringify(file)), split });
        if (split) this.#persistedFileIds.add(id);
      }
    }
    for (const el of elements) if (isElement(el)) this.#set(el);
  }

  #set(el: Element): void {
    this.#remove(el.id);
    const size = utf8Length(JSON.stringify(el));
    this.#elements.set(el.id, el);
    this.#sizes.set(el.id, size);
    this.#elementBytes += size;
    const file = fileIdOf(el);
    if (file) this.#refs.set(file, (this.#refs.get(file) ?? 0) + 1);
  }

  #remove(id: string): void {
    const prev = this.#elements.get(id);
    if (!prev) return;
    this.#elements.delete(id);
    this.#elementBytes -= this.#sizes.get(id) ?? 0;
    this.#sizes.delete(id);
    const file = fileIdOf(prev);
    if (file) {
      const n = (this.#refs.get(file) ?? 1) - 1;
      if (n > 0) this.#refs.set(file, n);
      else this.#refs.delete(file);
    }
  }

  /** The bytes of what toData() stores (JSON.stringify of it), with the
   * elements, settings and referenced images given. */
  static #bytes(head: Record<string, unknown>, elementBytes: number, elementCount: number, files: Iterable<[string, number]>): number {
    let fileBytes = 0;
    let fileCount = 0;
    for (const [id, bytes] of files) {
      fileBytes += utf8Length(JSON.stringify(id)) + 1 + bytes;
      fileCount++;
    }
    // {<head>,"elements":[…],"files":{…}}
    const headBytes = utf8Length(JSON.stringify(head));
    return headBytes + 21 + 2 + elementBytes + Math.max(0, elementCount - 1) + 2 + fileBytes + Math.max(0, fileCount - 1);
  }

  #referencedFiles(refs: ReadonlyMap<string, number>): Array<[string, number]> {
    const out: Array<[string, number]> = [];
    for (const id of refs.keys()) {
      const file = this.#files.get(id);
      if (file) out.push([id, file.bytes]);
    }
    return out;
  }

  /** What a write stores, in bytes. */
  bytes(): number {
    return LiveScene.#bytes(
      { ...this.#extra, appState: this.#appState },
      this.#elementBytes,
      this.#elements.size,
      this.#referencedFiles(this.#refs),
    );
  }

  /** Applies a stroke unless the scene would then be over the limit. */
  apply(elements: readonly Element[], appState: Record<string, unknown> | undefined): ApplyResult {
    // Work out the size first, on copies of the counts, so a refused
    // stroke changes nothing.
    let elementBytes = this.#elementBytes;
    let count = this.#elements.size;
    const refs = new Map(this.#refs);
    const seen = new Map<string, Element | undefined>();
    const sized: Array<[Element, number]> = [];
    const unref = (el: Element | undefined) => {
      const file = el && fileIdOf(el);
      if (!file) return;
      const n = (refs.get(file) ?? 1) - 1;
      if (n > 0) refs.set(file, n);
      else refs.delete(file);
    };
    for (const el of elements) {
      const prev = seen.has(el.id) ? seen.get(el.id) : this.#elements.get(el.id);
      if (prev) {
        elementBytes -= seen.has(el.id) ? utf8Length(JSON.stringify(prev)) : (this.#sizes.get(el.id) ?? 0);
        count--;
        unref(prev);
      }
      if (el.isDeleted === true) {
        seen.set(el.id, undefined);
        continue;
      }
      const size = utf8Length(JSON.stringify(el));
      sized.push([el, size]);
      elementBytes += size;
      count++;
      const file = fileIdOf(el);
      if (file) refs.set(file, (refs.get(file) ?? 0) + 1);
      seen.set(el.id, el);
    }
    const nextAppState = appState ? { ...this.#appState, ...appState } : this.#appState;
    const bytes = LiveScene.#bytes({ ...this.#extra, appState: nextAppState }, elementBytes, count, this.#referencedFiles(refs));
    if (bytes > this.#max) return { ok: false, bytes };
    for (const el of elements) {
      if (el.isDeleted === true) this.#remove(el.id);
      else this.#set(el);
    }
    this.#appState = nextAppState;
    return { ok: true };
  }

  /** Keeps an image for elements that reference it, unless the scene,
   * or the images not yet referenced, would then be over the limit. */
  putFile(file: BoardFile): boolean {
    // An image's id names its content (Excalidraw hashes it): the first stays.
    if (this.#files.has(file.id)) return true;
    const bytes = utf8Length(JSON.stringify(file));
    const entry = { data: file, bytes, split: isSplitBoardFile(file.id, file) };
    const files = new Map(this.#files);
    files.set(file.id, entry);
    if (this.#refs.has(file.id)) {
      const referenced = [...this.#refs.keys()].flatMap((id): Array<[string, number]> => {
        const f = files.get(id);
        return f ? [[id, f.bytes]] : [];
      });
      if (LiveScene.#bytes({ ...this.#extra, appState: this.#appState }, this.#elementBytes, this.#elements.size, referenced) > this.#max)
        return false;
    } else {
      let loose = bytes;
      for (const [id, f] of this.#files) if (!this.#refs.has(id)) loose += f.bytes;
      if (loose > this.#max) return false;
    }
    this.#files.set(file.id, entry);
    return true;
  }

  file(id: string): BoardFile | undefined {
    return this.#files.get(id)?.data;
  }

  /** The scene a write stores: the elements in order, the settings and the
   * images they reference. */
  toData(): WhiteboardData {
    // Without a prototype: an id such as __proto__ is an image like any other.
    const files: Record<string, unknown> = Object.create(null);
    for (const id of this.#refs.keys()) {
      const file = this.#files.get(id);
      if (file) files[id] = file.data;
    }
    return { ...this.#extra, appState: { ...this.#appState }, elements: [...this.#elements.values()].sort(byIndex), files };
  }

  /** Builds an incremental save payload that omits already-persisted image blobs
   * (listing them in unchangedFiles) so 1s autosaves skip multi-megabyte files. */
  toSavePayload(): SceneSavePayload {
    const files: Record<string, unknown> = Object.create(null);
    const unchangedFiles: string[] = [];
    const persistedFiles: string[] = [];
    for (const id of this.#refs.keys()) {
      const file = this.#files.get(id);
      if (!file) continue;
      if (file.split) {
        persistedFiles.push(id);
        if (this.#persistedFileIds.has(id)) {
          unchangedFiles.push(id);
          continue;
        }
      }
      files[id] = file.data;
    }
    return {
      data: { ...this.#extra, appState: { ...this.#appState }, elements: [...this.#elements.values()].sort(byIndex), files },
      unchangedFiles,
      persistedFiles,
    };
  }

  /** Records the exact set of file IDs persisted by the last committed save. */
  markFilesPersisted(fileIds: Iterable<string>): void {
    this.#persistedFileIds.clear();
    for (const id of fileIds) this.#persistedFileIds.add(id);
  }
}
