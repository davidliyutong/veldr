// References to the things the UI acts on: which object of which kind on
// which machine. A menu, a command, a selection, a drag, an @mention or a
// hand-off to an agent carries these, never the object itself, so what
// they act on is read again when they act (another client may have changed
// it meanwhile). Every reference names its machine (`m`, the hub's id of
// it; "" for what the hub keeps for all machines, a vault variable) and the
// fields that tell the object apart from the others of its kind there,
// nothing more: a label or a title is looked up, not carried.

import { APP_SLUG } from '@workspace/client-core/brand';

/** A file of a machine: its absolute path. */
export interface FileRef {
  kind: 'file';
  m: string;
  path: string;
}

/** A directory of a machine: its absolute path. */
export interface DirRef {
  kind: 'dir';
  m: string;
  path: string;
}

/** A terminal of a machine's terminal core, in a pane or not: its address. */
export interface TerminalRef {
  kind: 'terminal';
  m: string;
  terminal: string;
}

/** A pane of a machine's layout: its key (a terminal's address, view:<id>,
 * preview:<id>, code:<id>; core/layout.ts paneKey). */
export interface PaneRef {
  kind: 'pane';
  m: string;
  pane: string;
}

/** A tab of a workspace. Tabs have no ids of their own: a tab is known by
 * its first pane (workbench/multiSelect.ts tabId), which stays with it when
 * tabs move, where a position would name another tab. */
export interface TabRef {
  kind: 'tab';
  m: string;
  ws: string;
  tab: string;
}

/** A workspace of a machine's layout: its id. */
export interface WorkspaceRef {
  kind: 'workspace';
  m: string;
  ws: string;
}

/** A machine. */
export interface MachineRef {
  kind: 'machine';
  m: string;
}

/** A coding agent at work in a terminal: the terminal's address (the
 * attention list's key, actions/attention.ts). */
export interface AgentRef {
  kind: 'agent';
  m: string;
  terminal: string;
}

/** A conversation of the chat panes: its id (NotificationTarget's chat). */
export interface ChatRef {
  kind: 'chat';
  m: string;
  chat: string;
}

/** A TCP port of a machine (a forward, a program listening). */
export interface PortRef {
  kind: 'port';
  m: string;
  port: number;
}

/** A process of a machine: its pid. */
export interface ProcessRef {
  kind: 'process';
  m: string;
  pid: number;
}

/** A variable of the hub's vault: its name. */
export interface VariableRef {
  kind: 'variable';
  m: string;
  name: string;
}

/** A Git repository of a machine: its top level's absolute path (the
 * root its changes and commits name too). */
export interface RepoRef {
  kind: 'repo';
  m: string;
  repo: string;
}

/** A changed file of a repository: the repository's root, the file's path
 * in it, and whether the change is the staged one. */
export interface GitChangeRef {
  kind: 'gitChange';
  m: string;
  repo: string;
  path: string;
  staged: boolean;
}

/** A commit of a repository: the repository's root and its hash. */
export interface CommitRef {
  kind: 'commit';
  m: string;
  repo: string;
  hash: string;
}

/** A whiteboard: its id. */
export interface WhiteboardRef {
  kind: 'whiteboard';
  m: string;
  id: string;
}

/** A Web App: its id. */
export interface WebAppRef {
  kind: 'webApp';
  m: string;
  id: string;
}

/** Text selected in a pane (or elsewhere, without one): the text itself,
 * since nothing else names it once the selection changes. */
export interface TextSelectionRef {
  kind: 'textSelection';
  m: string;
  text: string;
  pane?: string;
}

export type ObjectRef =
  | FileRef
  | DirRef
  | TerminalRef
  | PaneRef
  | TabRef
  | WorkspaceRef
  | MachineRef
  | AgentRef
  | ChatRef
  | PortRef
  | ProcessRef
  | VariableRef
  | RepoRef
  | GitChangeRef
  | CommitRef
  | WhiteboardRef
  | WebAppRef
  | TextSelectionRef;

export type ObjectKind = ObjectRef['kind'];

/** The reference of one kind. */
export type ObjectRefOf<K extends ObjectKind> = Extract<ObjectRef, { kind: K }>;

/** What a field of a reference holds; `?` after the type: it may be absent. */
type FieldType = 'string' | 'path' | 'port' | 'pid' | 'boolean' | 'string?';

/** The fields that tell an object apart from the others of its kind (all
 * but kind and m), in the order its key lists them, with what they hold. */
const FIELDS: { readonly [K in ObjectKind]: readonly (readonly [Exclude<keyof ObjectRefOf<K>, 'kind' | 'm'>, FieldType])[] } = {
  file: [['path', 'path']],
  dir: [['path', 'path']],
  terminal: [['terminal', 'string']],
  pane: [['pane', 'string']],
  tab: [
    ['ws', 'string'],
    ['tab', 'string'],
  ],
  workspace: [['ws', 'string']],
  machine: [],
  agent: [['terminal', 'string']],
  chat: [['chat', 'string']],
  port: [['port', 'port']],
  process: [['pid', 'pid']],
  variable: [['name', 'string']],
  repo: [['repo', 'path']],
  gitChange: [
    ['repo', 'path'],
    ['path', 'string'],
    ['staged', 'boolean'],
  ],
  commit: [
    ['repo', 'path'],
    ['hash', 'string'],
  ],
  whiteboard: [['id', 'string']],
  webApp: [['id', 'string']],
  textSelection: [
    ['text', 'string'],
    ['pane', 'string?'],
  ],
};

/** Every kind, in FIELDS' order. */
export const OBJECT_KINDS = Object.keys(FIELDS) as readonly ObjectKind[];

const KINDS: ReadonlySet<string> = new Set(OBJECT_KINDS);

export function isObjectKind(v: unknown): v is ObjectKind {
  return typeof v === 'string' && KINDS.has(v);
}

/** Whether a reference is of a kind (a type guard). */
export function isRefOf<K extends ObjectKind>(ref: ObjectRef, kind: K): ref is ObjectRefOf<K> {
  return ref.kind === kind;
}

/** A path's reference: a directory's or a file's. */
export function pathRef(m: string, path: string, isDir = false): FileRef | DirRef {
  return isDir ? { kind: 'dir', m, path } : { kind: 'file', m, path };
}

/** The references of a kind among refs, in their order. */
export function refsOf<K extends ObjectKind>(refs: readonly ObjectRef[], kind: K): ObjectRefOf<K>[] {
  return refs.filter((r): r is ObjectRefOf<K> => r.kind === kind);
}

/** The field values of a reference, as its key lists them. */
function values(ref: ObjectRef): unknown[] {
  const fields = FIELDS[ref.kind] as readonly (readonly [string, FieldType])[];
  return fields.map(([f]) => (ref as unknown as Record<string, unknown>)[f]);
}

/** A string that is the same for references to the same object and differs
 * for any other: its kind, machine and fields, in a fixed order (fields
 * absent count as such), so it keys maps and sets of references. */
export function refKey(ref: ObjectRef): string {
  return JSON.stringify([ref.kind, ref.m, ...values(ref).map((v) => (v === undefined ? null : v))]);
}

/** Whether two references name the same object. */
export function sameRef(a: ObjectRef, b: ObjectRef): boolean {
  return refKey(a) === refKey(b);
}

/** Whether two lists name the same objects, in any order. */
export function sameRefs(a: readonly ObjectRef[], b: readonly ObjectRef[]): boolean {
  if (a.length !== b.length) return false;
  const keys = new Set(a.map(refKey));
  return keys.size === new Set(b.map(refKey)).size && b.every((r) => keys.has(refKey(r)));
}

/** The longest string a reference's field may hold (a selection's text
 * included); longer ones are not taken from outside the page. */
const MAX_FIELD = 1 << 20;

function validField(v: unknown, type: FieldType): boolean {
  switch (type) {
    case 'string':
      return typeof v === 'string' && v !== '' && v.length <= MAX_FIELD;
    case 'string?':
      return v === undefined || (typeof v === 'string' && v !== '' && v.length <= MAX_FIELD);
    case 'path':
      return typeof v === 'string' && v !== '' && v.length <= 4096 && !v.includes('\0');
    case 'port':
      return Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 65535;
    case 'pid':
      return Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 0x7fffffff;
    case 'boolean':
      return typeof v === 'boolean';
  }
}

/** The reference a value holds, with only its own fields; undefined unless
 * it is one, each field of the type its kind gives it. */
export function toObjectRef(v: unknown): ObjectRef | undefined {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  if (!isObjectKind(o.kind) || typeof o.m !== 'string' || o.m.length > 256) return undefined;
  const out: Record<string, unknown> = { kind: o.kind, m: o.m };
  for (const [f, type] of FIELDS[o.kind] as readonly (readonly [string, FieldType])[]) {
    if (!validField(o[f], type)) return undefined;
    if (o[f] !== undefined) out[f] = o[f];
  }
  return out as unknown as ObjectRef;
}

/** Whether a value is a reference as toObjectRef takes it (extra fields
 * aside). */
export function isObjectRef(v: unknown): v is ObjectRef {
  return toObjectRef(v) !== undefined;
}

/** The type of the data a drag of objects carries, named for the product
 * (brand.ts), so another application's drag never passes for one. */
export const OBJECTS_MIME = `application/x-${APP_SLUG}-objects+json`;

/** The most references one drag carries. */
export const MAX_DRAG_REFS = 10_000;

/** What a drag of these objects carries (OBJECTS_MIME's data). */
export function encodeRefs(refs: readonly ObjectRef[]): string {
  return JSON.stringify({ v: 1, refs: refs.map((r) => toObjectRef(r) ?? r) });
}

/** The references a drag's data carries; undefined when it is not what
 * encodeRefs writes (any page can put data of any type in a drag): not
 * JSON, another version, too many, or a reference that is not one. */
export function decodeRefs(data: string): ObjectRef[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const { v, refs } = parsed as { v?: unknown; refs?: unknown };
  if (v !== 1 || !Array.isArray(refs) || refs.length > MAX_DRAG_REFS) return undefined;
  const out: ObjectRef[] = [];
  for (const r of refs) {
    const ref = toObjectRef(r);
    if (!ref) return undefined;
    out.push(ref);
  }
  return out;
}

/** Puts references into a drag (dragstart's DataTransfer). */
export function writeDragRefs(dt: Pick<DataTransfer, 'setData'>, refs: readonly ObjectRef[]) {
  dt.setData(OBJECTS_MIME, encodeRefs(refs));
}

/** The references a drag carries (drop's DataTransfer), undefined when it
 * carries none or what it carries is not valid. */
export function readDragRefs(dt: Pick<DataTransfer, 'getData' | 'types'>): ObjectRef[] | undefined {
  if (!Array.from(dt.types).includes(OBJECTS_MIME)) return undefined;
  return decodeRefs(dt.getData(OBJECTS_MIME));
}
