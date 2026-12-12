// Canonical cross-plugin ServiceToken contracts.
// Strictly type-only imports plus createServiceToken() calls: ZERO imports from
// any plugin directory (../git, ../files, ../ai, ../databases, ../chat, etc.).
import type { ComponentType, ReactNode } from 'react';
import type * as MonacoNs from 'monaco-editor';
import type { MenuEntry } from '../../contextMenu';
import type { DocKey } from '../../lib/docViewState';
import type { LineChange } from '../../lib/lineDiff';
import type { ScrollLink } from '../../lib/scrollLink';
import { createServiceToken } from './services';

export type { LineChange };

/** Minimal read-only reactive store interface satisfied by Zustand stores. */
export interface ReadonlyServiceStore<T> {
  (): T;
  <U>(selector: (state: T) => U): U;
  getState(): T;
  subscribe(listener: (state: T, prevState: T) => void): () => void;
}

// ---- FileDecorationsService ----

export interface FileDecoration {
  /** A CSS color for the entry name (e.g. a design token CSS variable). */
  color?: string;
  /** Short status badge shown at the row's end (1-2 characters). */
  badge?: string;
  tooltip?: string;
}

export type DecorationProvider = (m: string, dir: string) => Record<string, FileDecoration> | undefined;

export interface ShownDirsState {
  m?: string;
  dirs: readonly string[];
}

export interface DecorationVersionState {
  v: number;
}

export interface FileTreeOptions {
  hidden: boolean;
  exclude?: readonly string[];
}

export interface FileDecorationsApi {
  registerProvider(provider: DecorationProvider): () => void;
  refresh(): void;
  onExplorerRefresh(fn: () => void): () => void;
  setTreeNote(id: string, text: string | undefined): void;
  useShownDirs: ReadonlyServiceStore<ShownDirsState>;
  useDecorationVersion: ReadonlyServiceStore<DecorationVersionState>;
  isExcluded(patterns: readonly string[] | undefined, name: string): boolean;
  /** Optional explorer tree metadata used by decoration providers. */
  getTreeOptions?(): FileTreeOptions;
  onTreeOptionsChange?(fn: (next: FileTreeOptions, prev: FileTreeOptions) => void): () => void;
  listedNames?(m: string, dir: string): readonly string[];
  /** Settled file/directory change notifications observed on any machine. */
  onFileActivity?(fn: (m: string, path: string, exists: boolean) => void): () => void;
}

export const FileDecorationsService = createServiceToken<FileDecorationsApi>('files.decorations');

// ---- QuickDiffService ----

export interface QuickDiffProvider {
  follow(m: string, path: string): () => void;
  original(m: string, path: string): Promise<string | undefined>;
  openChanges?(m: string, path: string): void;
}

export interface QuickDiffApi {
  registerProvider(provider: QuickDiffProvider): () => void;
  lineChanges(base: string, text: string): LineChange[];
  quickDiff(): QuickDiffProvider | undefined;
  /** Optional diff utility helpers shared with AI diff review. */
  matchLines?(a: readonly string[], b: readonly string[], maxD?: number): Int32Array | undefined;
  hasBinaryNul?(s: string): boolean;
  isDiffSafeText?(s: string): boolean;
  maxDiffBytes?: number;
}

export const QuickDiffService = createServiceToken<QuickDiffApi>('files.quickDiff');

// ---- FileExplorerService ----

export interface OpenEditorOptions {
  preview?: boolean;
  side?: boolean;
  line?: number;
  col?: number;
  endLine?: number;
  endCol?: number;
  from?: string;
  focus?: boolean;
  /** Target workspace id (overrides originOf(from)); mirrors openView. */
  workspace?: string;
  /** Whether to select/focus the target tab (false opens behind). */
  select?: boolean;
}

export interface FileMenuOptions {
  isDir?(p: string): boolean;
  root?: string;
  el?: HTMLElement | null;
  reveal?: boolean;
  /** When true, omits the top-level "Open" item (for menus that supply their own open action). */
  omitOpen?: boolean;
}

export interface FileStatEntry {
  path: string;
  exists: boolean;
  is_dir?: boolean;
  size: number;
  mtime: number;
  error?: string;
}

export interface FileWriteResult {
  paths?: string[];
  entry?: FileStatEntry;
  failed?: Record<string, string>;
}

export type FileWriteExpect = { mtime: number; size: number } | 'new' | 'force';

export interface FileExplorerApi {
  fileMenuEntries(m: string, paths: readonly string[], opts?: FileMenuOptions): MenuEntry[];
  followedDir(): string | undefined;
  recentDirectory(): string | undefined;
  copyText(text: string): Promise<void>;
  stat(m: string, paths: string[]): Promise<FileStatEntry[]>;
  write(m: string, path: string, text: string, expect: FileWriteExpect): Promise<FileWriteResult>;
  /** Optional error classification helpers for callers writing files. */
  errorText?(err: unknown): string;
  isConflictError?(err: unknown): err is Error & { current: FileStatEntry };
  isPartialWriteError?(err: unknown): boolean;
}

export const FileExplorerService = createServiceToken<FileExplorerApi>('files.explorer');

// ---- GitRepoService ----

export type GitDiffMode = 'worktree' | 'staged' | 'commit' | 'compare';

export interface GitDiffView {
  repo: string;
  path: string;
  mode: GitDiffMode;
  rev?: string;
  rev2?: string;
  orig?: string;
  parent?: number;
  untracked?: boolean;
}

export type GitBlobSource = 'worktree' | 'index' | 'head' | string;

export interface GitBlob {
  exists: boolean;
  binary?: boolean;
  tooLarge?: boolean;
  text: string;
  size: number;
  mtime?: number;
  digest?: string;
  submodule?: boolean;
  commit?: string;
}

export interface GitDiffStat {
  worktree: Record<string, [number, number]>;
  staged: Record<string, [number, number]>;
  worktreeBinary?: string[];
  stagedBinary?: string[];
}

export interface GitRepoApi {
  useRepoBranch(m: string | undefined, root: string | undefined): string | undefined;
  useReposOf(m: string | undefined, dir: string | undefined): { roots?: string[]; error?: string };
  /** Non-hook reactive accessors so consumers can subscribe safely via
   * useSyncExternalStore while Git loads lazily or is disabled/suspended. */
  getRepoBranch?(m: string, root: string): string | undefined;
  watchRepoBranch?(m: string, root: string, onChange: () => void): () => void;
  getReposOf?(m: string, dir: string): { roots?: string[]; error?: string };
  watchReposOf?(m: string, dir: string, onChange: () => void): () => void;
  openDiff(m: string, view: GitDiffView, from?: string, opts?: { own?: boolean; beside?: boolean }): void | Promise<unknown>;
  readBlob(
    m: string,
    repo: string,
    path: string,
    source: GitBlobSource,
    parent?: number,
    signal?: AbortSignal,
    maxBytes?: number,
  ): Promise<GitBlob>;
  diffStat(m: string, repo: string, opts?: { stagedOnly?: boolean; signal?: AbortSignal }): Promise<GitDiffStat>;
}

export const GitRepoService = createServiceToken<GitRepoApi>('git.repo');

// ---- GitAiHooksService ----

export interface GitCommitActionProps {
  machine: string;
  repo: string;
  stagedCount: number;
  stagedFingerprint: string;
  draft: string;
  amend: boolean;
  busy: boolean;
  onApplyDraft: (text: string) => void;
  /** Places the action's button (in the commit row, which stays one line)
   * and its notes (an error, a notice, a result kept apart; below the row).
   * Without it they follow each other. */
  layout?: (button: ReactNode, notes: ReactNode) => ReactNode;
}

export interface GitDiffReviewContext {
  machine: string;
  pane?: string;
  repo: string;
  path: string;
  mode: GitDiffMode;
  rev?: string;
  rev2?: string;
  orig?: string;
  parent?: number;
  binary: boolean;
  tooLarge: boolean;
  ready: boolean;
  inline: boolean;
  fold: boolean;
  leftText: string;
  rightText: string;
  monaco?: typeof MonacoNs;
  editor?: MonacoNs.editor.IStandaloneDiffEditor;
  diffVersion: number;
}

export interface GitBatchReviewProps {
  machine: string;
  repo: string;
  mode: GitDiffMode;
  rev?: string;
  rev2?: string;
  parent?: number;
  files: ReadonlyArray<{ path: string; orig?: string; binary?: boolean; untracked?: boolean; submodule?: boolean }>;
}

export interface DiffJumpTarget {
  machine: string;
  repo: string;
  path: string;
  mode: GitDiffMode;
  rev?: string;
  rev2?: string;
  startLine: number;
  hunkId?: string;
  contentHash?: string;
  nonce: number;
}

export interface GitAiHooksState {
  commitAction?: ComponentType<GitCommitActionProps>;
  diffToolbarAction?: ComponentType<{ ctx: GitDiffReviewContext }>;
  diffOverlay?: ComponentType<{ ctx: GitDiffReviewContext }>;
  batchReviewAction?: ComponentType<GitBatchReviewProps>;
  pendingJump?: DiffJumpTarget;
}

export interface DiffJumpMatch {
  machine: string;
  repo: string;
  path: string;
  mode: string;
  rev?: string;
  rev2?: string;
}

export interface GitAiHooksApi {
  register(hooks: Omit<GitAiHooksState, 'pendingJump'>): () => void;
  useHooks: ReadonlyServiceStore<GitAiHooksState>;
  requestDiffJump(target: Omit<DiffJumpTarget, 'nonce'>): void;
  consumeDiffJump(match: DiffJumpMatch): DiffJumpTarget | undefined;
}

export const GitAiHooksService = createServiceToken<GitAiHooksApi>('git.aiHooks');

// ---- DatabasesService ----

export interface DatabasesApi {
  openDatabaseTab(m: string, opts?: { connId?: string; path?: string }): Promise<string | undefined>;
  showSqliteInPane(m: string, pane: string, path: string): void;
  hasSqliteExtension(path: string): boolean;
  hasSqliteHeader(bytes: Uint8Array): boolean;
  sniffSqliteFile(m: string, path: string, signal?: AbortSignal): Promise<boolean>;
}

export const DatabasesService = createServiceToken<DatabasesApi>('databases');

// ---- SearchService ----

export interface SearchApi {
  /** Find in Folder: Project Search shown, searching dir of machine m. */
  findInFolder(m: string, dir: string): void;
}

export const SearchService = createServiceToken<SearchApi>('search');

// ---- ChatImportService ----

export interface ChatImportTarget {
  kind: string;
  session: string;
  cwd: string;
  chat?: string;
}

export interface ChatImportApi {
  importSession(m: string, target: ChatImportTarget, from?: string): Promise<string | undefined>;
}

export const ChatImportService = createServiceToken<ChatImportApi>('chat.import');

// ---- CollabLinkService ----

/** A chat pane, for what Agent Collaboration says of it in its header. */
export interface CollabChatIndicatorProps {
  m: string;
  chat: string;
  /** The pane's key (view:<id>): where the chat is shown. */
  pane: string;
}

export interface CollabLinkApi {
  /** Whether the chat's agent has its collaboration MCP server, and what it
   * reaches through it; draws nothing for a chat that does not collaborate. */
  ChatIndicator: ComponentType<CollabChatIndicatorProps>;
  /** A browser pane's notice of the agents (under its address): an agent
   * drives its page (Take Over, Stop), or the user took it over (Give
   * Back); nothing otherwise. viewId is the pane's `<machine>|<pane id>`. */
  BrowserAgentNotice?: ComponentType<{ viewId: string }>;
  /** Returns the takeover session id if `chat` was superseded by a handover. */
  getChatSupersededBy?(m: string, chat: string): string | undefined;
  /** Subscribes to supersession updates (for useSyncExternalStore consumers). */
  subscribeChatSuperseded?(onChange: () => void): () => void;
}

export const CollabLinkService = createServiceToken<CollabLinkApi>('collab.link');

// ---- PdfViewerService ----

/** A PDF to show: its bytes (blob) or, for a file too large to keep, its
 * URL, read with range requests. */
export interface PdfViewerProps {
  blob?: Blob;
  url?: string;
  /** Changes when the file does: the new version takes the old one's place. */
  version?: string;
  title: string;
  /** Whether the hosting pane is currently visible (false while kept hidden
   * in an inactive tab or behind Settings). Defaults to true. */
  shown?: boolean;
  /** The views it scrolls with (the Git diff's two versions). */
  scroll?: ScrollLink;
  /** Where the reader's place (page, zoom, scroll) is kept, if anywhere. */
  storageKey?: DocKey;
  /** Explicit opt-out from reading-position persistence (e.g. Git binary diffs). */
  persist?: boolean;
  /** The file's own entries (Download, Copy Path, Reveal…), after the
   * document's in its context menu. */
  menu?: () => MenuEntry[];
}

export interface PdfViewerApi {
  PdfView: ComponentType<PdfViewerProps>;
}

export const PdfViewerService = createServiceToken<PdfViewerApi>('pdf.viewer');

// ---- CodeEditorService ----

export interface CodeEditorApi {
  readonly icon: ComponentType<{ className?: string }>;
  /** Localized "Open in VS Code" label for toolbar buttons (e.g. PreviewPane). */
  readonly openLabel: string;
  openFolder(m: string, folder?: string): Promise<void>;
  openFile(m: string, path: string, opts?: { line?: number; col?: number; from?: string }): Promise<void>;
  openDiff(m: string, folder?: string, from?: string): Promise<void>;
  openGitGraph(m: string, folder?: string, from?: string): Promise<void>;
  reloadPane(m: string, id: string): void;
  stopServer(m: string): Promise<void>;
}

export const CodeEditorService = createServiceToken<CodeEditorApi>('vscode.editor');

// ---- WorkspaceEnvService ----

export interface EnvInjectionNotice {
  locked?: boolean;
  corrupt?: boolean;
  logFailed?: boolean;
  missing?: readonly string[];
}

export interface WorkspaceEnvApi {
  /** Warns the user if starting a pane in `(m, workspace)` will skip linked
   * environment variables (e.g. vault locked). Purely local and non-blocking. */
  warnBeforeLaunch(m: string, workspace: string): void;
  /** Surfaces a backend-reported env injection notice using the owning plugin's
   * localized copy and panel action. */
  reportInjectionResult(result: EnvInjectionNotice): void;
}

export const WorkspaceEnvService = createServiceToken<WorkspaceEnvApi>('vault.workspaceEnv');

// ---- FileOpenerService ----

export interface FileOpenerApi {
  /** Opens a file in the editor pane immediately (synchronous layout mutation;
   * EditorPane chunk loads lazily inside the opened pane). */
  openEditor(m: string, path: string, opts?: OpenEditorOptions): Promise<string>;
  /** Opens multiple files as kept editor tabs. */
  openFiles(m: string, paths: readonly string[]): Promise<void>;
  /** Checks via lightweight stat whether path is a directory; if so, opens the
   * Files panel and lazily reveals+expands it, returning true. Returns false
   * immediately for files or errors without loading the explorer UI. */
  openFolder(m: string, path: string): Promise<boolean>;
  /** Shows the Files panel immediately and lazily expands/selects path. */
  revealInExplorer(m: string, path: string): void;
  /** Shows the Files panel immediately and lazily roots it at dir. */
  openFolderInExplorer(m: string, dir: string): void;
  /** Checks once per machine whether system file manager reveal is available. */
  loadRevealable(m: string | undefined): void;
  useRevealable: ReadonlyServiceStore<Record<string, boolean>>;
  /** Opens path in Finder / system file manager on the hub host. */
  revealInSystem(m: string, path: string): Promise<void>;
  /** Builds file-path context menu entries eagerly without requiring FileExplorerService to load first. */
  fileMenuEntries?(m: string, paths: readonly string[], opts?: FileMenuOptions): MenuEntry[];
}

export const FileOpenerService = createServiceToken<FileOpenerApi>('files.opener');

// ---- FileWatchService ----

export interface FollowedFileState {
  exists: boolean;
  size: number;
  mtime: number;
  rev?: number;
}

export interface FileWatchOptions {
  notifyGone?: boolean;
  dir?: boolean;
  immediateOnPoll?: boolean;
}

export interface FileWatchApi {
  followFile(m: string, path: string, listener?: (s: FollowedFileState) => void, opts?: FileWatchOptions): () => void;
  useFileGone(m: string, path: string): boolean;
  /** Localized gone annotation (e.g. "deleted") when gone, else undefined. */
  useFileGoneLabel(m: string, path: string): string | undefined;
  /** Non-hook reactive accessors so consumers can subscribe safely via
   * useSyncExternalStore while FileWatchService loads lazily or is disabled. */
  getFileGoneLabel?(m: string, path: string): string | undefined;
  subscribeFileGone?(m: string, path: string, onChange: () => void): () => void;
}

export const FileWatchService = createServiceToken<FileWatchApi>('files.watch');

// ---- OutputService ----

export interface OutputLogEntry {
  readonly channel?: string;
  readonly level?: 'info' | 'warn' | 'error';
  readonly code?: string;
  readonly pluginId?: string;
  readonly machineId?: string;
  readonly message: string;
  readonly detail?: string;
}

export interface OutputApi {
  /** Opens the Output panel (in its placed location, bottom dock by default), optionally selecting a channel. */
  open(channel?: string): void;
  /** Records a redacted diagnostic entry into the local UI output stream. */
  log(entry: OutputLogEntry): void;
}

export const OutputService = createServiceToken<OutputApi>('output.diagnostics');
