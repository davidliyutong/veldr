import { mainWindow } from '@workspace/ui/window';
// @state board-connection | Window, user and board | the hub's strokes, this window's edits, claims and reconnects | apply the hub's strokes in its order and send this window's own | keep a stroke until the hub acknowledges it | Live whiteboard in a window
// @state-input window-access | A new identity drops the connections of the earlier one
// @state-input whiteboards | A deletion the hub announces ends the connection; a stored version it announces is known
//
// A window's connection to one board's live session on the hub
// (docs/features/51-whiteboard.md): one per board and user, shared by
// every pane of the window that shows the board, and kept after its last
// pane closes until the hub has acknowledged its strokes. Each pane's canvas
// is a view: the connection applies the hub's strokes and the other panes'
// edits to it without recording them for its undo, and sends the edits it
// reports while this window may draw. The hub holds the board; the window
// holds only strokes on their way to it.
import { onHubActivation } from '@host/registry';
import { useAccess } from '@host/access';
import { conn } from '@host/connection';
import { setUnsaved } from '@host/panes';
import { useStore } from '@host/windowState';
import { t } from '@host/i18n';
import { LiveRequestType, type BoardFile, type Drawer, type LiveEvent, type LivePosition, type LiveRequest } from '../shared/contract.ts';
import { canEditBoards } from './access';
import { isBoardMissing, whiteboardApi, WhiteboardCode, WhiteboardError, whiteboardErrorText, type WhiteboardRecord } from './api';
import {
  cloneJson,
  interacting,
  isBoardElement,
  persistentAppState,
  pointerDown,
  sameSettings,
  sceneSettings,
  type BoardElement,
  type WhiteboardData,
} from './scene';
import { boardSummaryWriter, boardTitleOf, noteBoardOpened, onLiveEvents, useWhiteboards } from './state';

/** At most this often a stroke goes to the hub; every frame or so. */
const STROKE_INTERVAL_MS = 16;
/** While a shape is being drawn, its stroke (all of a long line's points)
 * goes at most this often. */
export const DRAWING_INTERVAL_MS = 100;
/** A stroke the hub has not stored after this long (it writes every
 * second): closing asks, and the board is view only until it is stored. */
export const ACK_OVERDUE_MS = 5000;
/** How long a window letting go gives its text editor to commit, and the
 * focus to move from one of its panes of the board to another. */
const RELEASE_SETTLE_MS = 50;
/** Strokes that may wait for a read of the board; more, and it is read again. */
const MAX_BUFFERED_STROKES = 1000;

/** What a pane's canvas does for the connection (ExcalidrawCanvas). */
export interface CanvasHandle {
  /** Applies elements changed elsewhere as Excalidraw's collaboration
   * does, never recording them for the canvas's undo. */
  apply(elements: unknown[], settings?: Record<string, unknown>): void;
  /** Shows exactly this scene, never recorded for undo; forget also drops
   * the undo history (its own strokes were discarded). */
  reset(scene: WhiteboardData, forget: boolean): void;
  addFiles(files: BoardFile[]): void;
  /** The canvas's elements, deleted ones too. */
  elements(): readonly unknown[];
  /** Ends text editing, keeping what was typed. */
  endTextEditing(): void;
}

/** Who draws, as the pane's header says it. */
export type DrawerView =
  | { readonly kind: 'none' }
  | { readonly kind: 'elsewhere'; readonly device?: string }
  | { readonly kind: 'taking' }
  | { readonly kind: 'releasing' }
  | { readonly kind: 'resuming' }
  /** Strokes the hub has not stored for a while: view only until it has. */
  | { readonly kind: 'unsaved' }
  | { readonly kind: 'offline' };

type BoardStatus =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly editable: boolean; readonly drawer: DrawerView }
  /** The board could not be read: Retry reads it again. */
  | { readonly kind: 'failed'; readonly message: string }
  /** The hub answered that it has no such board. */
  | { readonly kind: 'gone' };

/** discarded: strokes drawn here could not be added (the board changed before they reached it); too_large: a change would take the board past its limit. */
type BoardNotice = 'discarded' | 'too_large';

export interface BoardSnapshot {
  readonly status: BoardStatus;
  readonly notice?: BoardNotice;
}

export interface BoardViewHandle {
  readonly boardId: string;
  subscribe(listener: () => void): () => void;
  getSnapshot(): BoardSnapshot;
  /** The scene to start a canvas from. */
  scene(): WhiteboardData;
  /** A canvas mounted (undefined: it unmounted). */
  attach(canvas: CanvasHandle | undefined): void;
  /** The canvas's first report: the scene as it restored it, not an edit. */
  restored(elements: readonly unknown[]): void;
  changed(elements: readonly unknown[], appState: Record<string, unknown>, files: Record<string, unknown>): void;
  /** Draws here instead of another device. */
  take(): void;
  /** Whether the pane has the focus: the focused pane of a tab on screen,
   * in a window that has the focus. */
  setFocused(focused: boolean): void;
  /** Reads the board again; writes nothing. */
  retry(): void;
  /** Sends what is drawn now rather than at the next frame. */
  flush(): void;
  dismissNotice(): void;
  release(): void;
}

type Role =
  | { readonly kind: 'free' }
  /** Another window of this device draws: drawing here takes over. */
  | { readonly kind: 'here' }
  /** Claimed: what is drawn waits until the hub answers. */
  | { readonly kind: 'claiming' }
  /** Back after a reconnect with strokes the hub has not applied. */
  | { readonly kind: 'resuming'; readonly joined: Joined }
  | { readonly kind: 'drawing' }
  /** The hub asked this window to let go (another window takes over): what
   * an interaction under way commits still goes, until it has let go (sent). */
  | { readonly kind: 'releasing'; readonly sent?: true }
  | { readonly kind: 'elsewhere'; readonly device?: string }
  | { readonly kind: 'taking' };

type Joined = Extract<LiveEvent, { t: 'joined' }>;
type Stroke = Extract<LiveEvent, { t: 'stroke' }>;

type State =
  /** Asked the hub for the board; forget: the next scene drops the undo history. */
  | { readonly kind: 'joining'; readonly forget: boolean }
  /** Reading the board as of `joined.at`; the strokes after it wait. */
  | { readonly kind: 'reading'; joined: Joined; readonly buffered: Stroke[]; readonly abort: AbortController; readonly forget: boolean }
  | { readonly kind: 'ready'; role: Role }
  /** The hub is out of reach: the board stays as it was, view only. */
  | { readonly kind: 'offline' }
  | { readonly kind: 'failed'; readonly message: string }
  | { readonly kind: 'gone' }
  /** The connection ended: nothing it started does anything any more. */
  | { readonly kind: 'closed' };

/** Strokes sent and not acknowledged; applied: the hub's session said it has them. */
interface Batch {
  readonly n: number;
  readonly elements: BoardElement[];
  readonly settings?: Record<string, unknown>;
  readonly sent: number;
  applied: boolean;
}

/** A pane's canvas: Excalidraw replaces its scene with initialData after
 * mounting, so it is followed only once it reported that scene (live). */
type Canvas =
  | { readonly kind: 'none' }
  | { readonly kind: 'mounting'; readonly handle: CanvasHandle }
  | { readonly kind: 'live'; readonly handle: CanvasHandle };

interface View {
  readonly m: string;
  readonly pane: string;
  /** The pane is the focused one of a tab on screen, in a window that has the focus. */
  focused: boolean;
  canvas: Canvas;
  /** The scene revision the canvas shows; -1: it has to catch up. */
  rev: number;
  /** The version of each element the canvas has, as last synchronized:
   * any other version it reports is its own edit. */
  seen: Map<string, number | undefined>;
  /** A view-only canvas changed (an interaction under way when drawing
   * moved): it shows the board again once the interaction ends. */
  diverged: boolean;
  /** The pointer is held down on this view's canvas. */
  pointerDown: boolean;
}

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/** This window's token: tells the hub its pages apart across reconnects. */
const WINDOW = randomToken();
/** This window's next batch: the hub knows a window by its token, so its batches count per window. */
let nextN = 1;

const versionOf = (el: unknown): number | undefined => (isBoardElement(el) && typeof el.version === 'number' ? el.version : undefined);
const imageOf = (el: BoardElement): string | undefined =>
  typeof el.fileId === 'string' && el.fileId && el.isDeleted !== true ? el.fileId : undefined;
const liveCanvas = (view: View): CanvasHandle | undefined => (view.canvas.kind === 'live' ? view.canvas.handle : undefined);

const roleOf = (by: Drawer): Role => {
  switch (by.kind) {
    case 'nobody':
      return { kind: 'free' };
    case 'you':
      return { kind: 'drawing' };
    case 'here':
      return { kind: 'here' };
    case 'elsewhere':
      return by.device ? { kind: 'elsewhere', device: by.device } : { kind: 'elsewhere' };
  }
};

const canDraw = (role: Role) => role.kind === 'free' || role.kind === 'here' || role.kind === 'claiming' || role.kind === 'drawing';
const holds = (role: Role) => role.kind === 'claiming' || role.kind === 'drawing';

type UnsavedGuard = NonNullable<Parameters<typeof setUnsaved>[2]>;
/** A request of this window, for the board its connection is for. */
type Request = LiveRequest extends infer R ? (R extends LiveRequest ? Omit<R, 'board'> : never) : never;

const connections = new Map<string, BoardConnection>();
const keyOf = (user: string | null, boardId: string) => JSON.stringify([user, boardId]);

class BoardConnection {
  readonly boardId: string;
  readonly user: string | null;
  #state: State = { kind: 'joining', forget: false };
  readonly #views = new Set<View>();
  readonly #listeners = new Set<() => void>();
  #snapshot: BoardSnapshot = { status: { kind: 'loading' } };
  #notice?: BoardNotice;

  // The board as the hub has it, with this window's strokes on top.
  #elements = new Map<string, BoardElement>();
  #settings: Record<string, unknown> = {};
  readonly #files = new Map<string, BoardFile>();
  /** The images the hub's session has. */
  readonly #onHub = new Set<string>();
  readonly #uploading = new Set<string>();
  #at: LivePosition = { session: '', seq: 0 };
  /** The latest stored version this window knows, with every stroke in it. */
  #version = 0;
  /** Scene replacements: a canvas started from an older one is reset. */
  #rev = 0;

  #pending: Batch[] = [];
  readonly #outbox = new Map<string, BoardElement>();
  /** Raw mutated Excalidraw elements accumulated while `#drawingShape` is true;
   * deep-cloned once at `#flush()`, `#bundle()`, `#data()`, or pointer-up. */
  readonly #dirtyRaw = new Map<string, BoardElement>();
  #outboxSettings?: Record<string, unknown>;
  #flushTimer?: ReturnType<typeof setTimeout>;
  #letGoTimer?: ReturnType<typeof setTimeout>;
  #lastFlush = Number.NEGATIVE_INFINITY;
  /** An interaction is under way (a shape being drawn, a drag, text being typed). */
  #drawingShape = false;
  #overdueTimer?: ReturnType<typeof setTimeout>;
  /** A stroke has waited ACK_OVERDUE_MS for the hub to store it. */
  #overdue = false;
  /** Panes whose close asks about strokes not acknowledged. */
  #reported: Array<{ m: string; pane: string }> = [];
  #lastPane?: { m: string; pane: string };
  readonly #drained = new Set<() => void>();
  /** Whether the hub counts this window among the board's viewers. */
  #listed = false;
  readonly #offConnected: () => void;
  readonly #offActivation: () => void;
  readonly #publish = boardSummaryWriter();

  constructor(boardId: string, user: string | null) {
    this.boardId = boardId;
    this.user = user;
    this.#offActivation = onHubActivation('whiteboard', (active) => {
      if (active && this.#listed) this.#connected(false);
      this.#connected(active);
    });
    this.#offConnected = useStore.subscribe((next, prev) => {
      if (next.connected !== prev.connected) this.#connected(next.connected);
    });
    this.#open(false);
  }

  // ---- what the panes see -------------------------------------------------

  /** What the panes show; nothing once the connection ended. */
  #status(): BoardStatus | undefined {
    const s = this.#state;
    switch (s.kind) {
      case 'joining':
      case 'reading':
        return this.#rev > 0 ? this.#readyStatus({ kind: 'resuming' }) : { kind: 'loading' };
      case 'ready':
        return this.#readyStatus(s.role);
      case 'offline':
        return { kind: 'ready', editable: false, drawer: { kind: 'offline' } };
      case 'failed':
        return { kind: 'failed', message: s.message };
      case 'gone':
        return { kind: 'gone' };
      case 'closed':
        return undefined;
    }
  }

  #emit(): void {
    const status = this.#status();
    if (!status) return;
    const next = { status, ...(this.#notice ? { notice: this.#notice } : {}) };
    if (JSON.stringify(this.#snapshot) === JSON.stringify(next)) return;
    this.#snapshot = Object.freeze(next);
    for (const fn of [...this.#listeners]) fn();
  }

  #readyStatus(role: Role | { kind: 'resuming' }): BoardStatus {
    if (role.kind === 'elsewhere')
      return { kind: 'ready', editable: false, drawer: role.device ? { kind: 'elsewhere', device: role.device } : { kind: 'elsewhere' } };
    if (role.kind === 'taking' || role.kind === 'releasing' || role.kind === 'resuming')
      return { kind: 'ready', editable: role.kind === 'releasing' && !role.sent, drawer: { kind: role.kind } };
    if (this.#overdue) return { kind: 'ready', editable: false, drawer: { kind: 'unsaved' } };
    return { kind: 'ready', editable: canDraw(role), drawer: { kind: 'none' } };
  }

  // ---- the hub ------------------------------------------------------------

  #send(msg: Request): void {
    conn.sendNow({ ...msg, board: this.boardId } satisfies LiveRequest);
  }

  #claim(): void {
    this.#send({ t: LiveRequestType.Claim, at: this.#at, version: this.#version });
  }

  /** Asks the hub for the board (again). */
  #open(forget: boolean): void {
    if (this.#state.kind === 'reading') this.#state.abort.abort();
    this.#state = { kind: 'joining', forget };
    this.#emit();
    if (!useStore.getState().connected) return;
    this.#send({ t: LiveRequestType.Open, window: WINDOW });
    this.#listed = true;
  }

  #connected(up: boolean): void {
    const s = this.#state;
    if (up) {
      if (s.kind !== 'gone') this.#open(s.kind === 'joining' || s.kind === 'reading' ? s.forget : false);
      return;
    }
    this.#listed = false;
    if (s.kind === 'gone') return;
    if (s.kind === 'reading') s.abort.abort();
    // What was drawn and not sent goes after the reconnect, if the board
    // has not changed meanwhile.
    this.#bundle();
    this.#endTextEditing();
    this.#state = this.#rev > 0 ? { kind: 'offline' } : { kind: 'failed', message: t('whiteboard.error.network') };
    this.#emit();
  }

  /** The hub announced that it stored the board as version. */
  heard(version: number): void {
    // Only a viewer already following the session has the strokes the version
    // stores: never before joined arrives or while resuming an earlier scene.
    const s = this.#state;
    if (this.#listed && (s.kind === 'reading' || (s.kind === 'ready' && s.role.kind !== 'resuming'))) {
      this.#version = Math.max(this.#version, version);
    }
  }

  event(e: LiveEvent): void {
    switch (e.t) {
      case 'joined':
        return this.#joined(e);
      case 'stroke':
        return this.#stroke(e);
      case 'saved':
        this.#version = Math.max(this.#version, e.version);
        return this.#saved(e.n);
      case 'drawing':
        return this.#drawing(e.by, e.seq);
      case 'claim':
        return e.granted ? this.#granted(e.seq, e.applied) : this.#claimRefused();
      case 'refused':
        return this.#refused(e.n, e.code);
      case 'release':
        return this.#releaseAsked();
      case 'gone':
        return this.gone();
      case 'unavailable':
        return e.transient ? this.#connected(false) : this.#unavailable(e.code);
    }
  }

  #joined(e: Joined): void {
    if (this.#state.kind !== 'joining') return;
    const forget = this.#state.forget;
    // What a session applied, and the images it has, are that session's.
    if (e.at.session !== this.#at.session) {
      for (const b of this.#pending) b.applied = false;
      this.#onHub.clear();
    }
    this.#pending = this.#pending.filter((b) => b.n > (e.stored ?? 0));
    for (const b of this.#pending) if (b.n <= (e.applied ?? 0)) b.applied = true;
    this.#checkOverdue();
    if (this.#pending.some((b) => !b.applied) && this.#rev > 0) {
      // Strokes the hub has not applied are added only if the board has
      // not changed since: it says so in its answer to the claim.
      this.#state = { kind: 'ready', role: { kind: 'resuming', joined: e } };
      this.#claim();
      this.#emit();
      return;
    }
    this.#pending = this.#pending.filter((b) => b.applied);
    this.#read(e, forget);
  }

  #read(joined: Joined, forget: boolean): void {
    const abort = new AbortController();
    this.#state = { kind: 'reading', joined, buffered: [], abort, forget };
    this.#emit();
    whiteboardApi.get(this.boardId, abort.signal).then(
      (record) => {
        const s = this.#state;
        if (s.kind !== 'reading' || s.abort !== abort) return;
        if (record.live?.session !== s.joined.at.session) return this.#open(s.forget);
        this.#loaded(record, record.live, s.joined.by, s.buffered, s.forget);
      },
      (error: unknown) => {
        const s = this.#state;
        if (s.kind !== 'reading' || s.abort !== abort) return;
        if (isBoardMissing(error)) return this.gone();
        this.#state = { kind: 'failed', message: whiteboardErrorText(error) };
        this.#emit();
      },
    );
  }

  #loaded(record: WhiteboardRecord, at: LivePosition, by: Drawer, buffered: readonly Stroke[], forget: boolean): void {
    const { data, ...summary } = record;
    this.#version = Math.max(this.#version, record.version);
    this.#elements = new Map();
    for (const el of data.elements) if (isBoardElement(el)) this.#elements.set(el.id, el);
    this.#settings = sceneSettings(data.appState);
    this.#onHub.clear();
    for (const [id, file] of Object.entries(data.files ?? {})) {
      this.#files.set(id, file as BoardFile);
      this.#onHub.add(id);
    }
    this.#at = at;
    this.#dirtyRaw.clear();
    this.#outbox.clear();
    this.#outboxSettings = undefined;
    for (const stroke of buffered) if (stroke.seq > this.#at.seq) this.#take(stroke);
    this.#fetchFiles([...this.#elements.values()]);
    this.#rev++;
    this.#state = { kind: 'ready', role: roleOf(by) };
    for (const view of this.#views) this.#resetView(view, forget);
    const { live: _live, ...plain } = summary;
    this.#publish(plain);
    noteBoardOpened(this.boardId);
    this.#emit();
    this.#leaveIfUnseen();
  }

  /** Takes a stroke of another window into the scene. */
  #take(e: Stroke): BoardElement[] {
    const elements = e.elements.filter(isBoardElement);
    for (const el of elements) {
      this.#dirtyRaw.delete(el.id);
      this.#elements.set(el.id, el);
    }
    if (e.appState) this.#settings = sceneSettings({ ...persistentAppState(this.#settings), ...e.appState });
    this.#at = { session: this.#at.session, seq: e.seq };
    return elements;
  }

  #stroke(e: Stroke): void {
    const s = this.#state;
    if (s.kind === 'reading') {
      s.buffered.push(e);
      // A read that does not come: ask again rather than keep every stroke.
      if (s.buffered.length > MAX_BUFFERED_STROKES) this.#open(s.forget);
      return;
    }
    if (s.kind !== 'ready' || e.seq <= this.#at.seq) return;
    // A stroke missed: read the board again.
    if (e.seq !== this.#at.seq + 1) return this.#open(false);
    const elements = this.#take(e);
    for (const view of this.#views) this.#applyTo(view, elements, e.appState ? this.#settings : undefined);
    this.#fetchFiles(elements);
  }

  #saved(n: number): void {
    this.#pending = this.#pending.filter((b) => b.n > n);
    this.#checkOverdue();
    if (this.#pending.length === 0) for (const fn of [...this.#drained]) fn();
    this.#leaveIfUnseen();
  }

  #drawing(by: Drawer, seq: number): void {
    const s = this.#state;
    if (s.kind === 'reading') {
      s.joined = { ...s.joined, by };
      return;
    }
    if (s.kind !== 'ready') return;
    const was = s.role;
    // A claim's answer, not this, says whether it was granted.
    if (was.kind === 'claiming' || was.kind === 'resuming' || was.kind === 'taking') return;
    s.role = roleOf(by);
    // Drawing moved on before this window let go (another window's time to
    // wait for it ran out): what it had not sent can no longer be.
    if (
      by.kind !== 'you' &&
      (was.kind === 'drawing' || was.kind === 'releasing') &&
      (this.#outbox.size || this.#dirtyRaw.size || this.#outboxSettings)
    )
      return this.#discard(nextN, 'discarded');
    this.#at = { session: this.#at.session, seq };
    if (!canDraw(s.role)) this.#endTextEditing();
    this.#emit();
    this.#maybeLetGo();
  }

  #granted(seq: number, applied: number | undefined): void {
    const s = this.#state;
    if (s.kind !== 'ready') return;
    const role = s.role;
    if (role.kind === 'resuming') {
      this.#at = { session: role.joined.at.session, seq };
      // The board is as this window shows it: what the hub has not applied
      // goes again, the usual way (images first), each element as last drawn.
      for (const b of this.#pending) if (b.n <= (applied ?? 0)) b.applied = true;
      const back = this.#pending.filter((b) => !b.applied);
      this.#pending = this.#pending.filter((b) => b.applied);
      const again = new Map<string, BoardElement>();
      let settings: Record<string, unknown> | undefined;
      for (const b of back) {
        for (const el of b.elements) again.set(el.id, el);
        settings = b.settings ?? settings;
      }
      for (const [id, el] of again) if (!this.#outbox.has(id) && !this.#dirtyRaw.has(id)) this.#outbox.set(id, el);
      this.#outboxSettings ??= settings;
      this.#checkOverdue();
    } else if (role.kind === 'claiming' || role.kind === 'taking') this.#at = { session: this.#at.session, seq };
    else return;
    s.role = { kind: 'drawing' };
    this.#emit();
    this.#flush(true);
    this.#maybeLetGo();
    this.#leaveIfUnseen();
  }

  #claimRefused(): void {
    const s = this.#state;
    if (s.kind !== 'ready') return;
    const role = s.role;
    // Another window drew first: what was drawn here goes.
    if (role.kind === 'claiming') return this.#discard(nextN, undefined);
    if (role.kind === 'resuming') {
      // The board changed while this window was away: its strokes the hub
      // has not applied are not added.
      this.#pending = this.#pending.filter((b) => b.applied);
      return this.#discard(nextN, 'discarded');
    }
    if (role.kind === 'taking') this.#open(false);
  }

  #refused(n: number, code: string): void {
    const batch = this.#pending.find((b) => b.n === n);
    if (!batch || batch.applied) return;
    this.#discard(n, code === WhiteboardCode.PayloadTooLarge ? 'too_large' : 'discarded');
  }

  /** Drops this window's strokes from batch `from` on and what it has not
   * sent, and shows the board as the hub has it, without them. */
  #discard(from: number, notice: BoardNotice | undefined): void {
    this.#pending = this.#pending.filter((b) => b.n < from || b.applied);
    this.#checkOverdue();
    this.#clearOutbox();
    if (notice) this.#notice = notice;
    this.#open(true);
  }

  #releaseAsked(): void {
    const s = this.#state;
    if (s.kind !== 'ready' || s.role.kind !== 'drawing') return;
    s.role = { kind: 'releasing' };
    this.#emit();
    this.#maybeLetGo();
  }

  /** The hub asked this window to let go, or it draws and none of its panes
   * of the board has the focus; focus coming back takes nothing. */
  #letGoWanted(): boolean {
    const s = this.#state;
    if (s.kind !== 'ready') return false;
    if (s.role.kind === 'releasing') return !s.role.sent;
    return s.role.kind === 'drawing' && this.#views.size > 0 && ![...this.#views].some((v) => v.focused);
  }

  #anyPointerDown(): boolean {
    for (const view of this.#views) if (view.pointerDown) return true;
    return false;
  }

  /** Lets go, once wanted, when no pointer is held down and the images
   * drawn are on the hub, its text committed and what was drawn sent first.
   * Checked whenever one of these may change; one timer. */
  #maybeLetGo(): void {
    if (!this.#letGoWanted()) {
      if (this.#letGoTimer !== undefined) clearTimeout(this.#letGoTimer);
      this.#letGoTimer = undefined;
      return;
    }
    if (this.#letGoTimer !== undefined) return;
    this.#endTextEditing();
    this.#letGoTimer = setTimeout(() => {
      this.#letGoTimer = undefined;
      const s = this.#state;
      if (s.kind !== 'ready' || !this.#letGoWanted() || this.#anyPointerDown() || this.#awaitingUpload()) return;
      this.#flush(true);
      this.#send({ t: LiveRequestType.Release });
      s.role = s.role.kind === 'releasing' ? { kind: 'releasing', sent: true } : { kind: 'free' };
      this.#emit();
    }, RELEASE_SETTLE_MS);
  }

  #focus(view: View, focused: boolean): void {
    view.focused = focused;
    this.#maybeLetGo();
  }

  /** The hub has no such board: it was deleted (also while this window was away). */
  gone(): void {
    if (this.#state.kind === 'reading') this.#state.abort.abort();
    this.#listed = false;
    this.#state = { kind: 'gone' };
    this.#pending = [];
    this.#clearOutbox();
    this.#checkOverdue();
    for (const fn of [...this.#drained]) fn();
    this.#emit();
    if (this.#views.size === 0) this.#dispose();
  }

  #unavailable(code: string): void {
    if (this.#state.kind === 'reading') this.#state.abort.abort();
    this.#endTextEditing();
    this.#state = { kind: 'failed', message: whiteboardErrorText(new WhiteboardError(code, '')) };
    this.#emit();
  }

  // ---- this window's edits ----------------------------------------------

  /** The canvas's edits, and deleted copies of what it no longer has. */
  #edits(view: View, elements: readonly unknown[]): { edits: BoardElement[]; replaced: BoardElement[] } {
    const edits: BoardElement[] = [];
    const replaced: BoardElement[] = [];
    const present = new Set<string>();
    for (const el of elements) {
      if (!isBoardElement(el)) continue;
      present.add(el.id);
      const seen = view.seen.get(el.id);
      const version = versionOf(el);
      if (view.seen.has(el.id) && seen === version) continue;
      view.seen.set(el.id, version);
      // A deleted element the board never had is nobody's edit.
      if (el.isDeleted === true && !this.#elements.has(el.id) && !this.#dirtyRaw.has(el.id)) continue;
      edits.push(el);
    }
    // A scene replaced (a file opened or dropped) leaves no deleted copy of
    // what it replaced: delete it as Excalidraw does.
    for (const id of [...view.seen.keys()]) {
      if (present.has(id)) continue;
      view.seen.delete(id);
      const had = this.#dirtyRaw.get(id) ?? this.#elements.get(id);
      if (had && had.isDeleted !== true)
        replaced.push({ ...had, isDeleted: true, version: (versionOf(had) ?? 0) + 1, versionNonce: Math.floor(Math.random() * 2 ** 31) });
    }
    return { edits: [...edits, ...replaced], replaced };
  }

  /** Clones accumulated raw edits into `#elements` and `#outbox` at flush/bundle/data/pointer-up boundaries. */
  #materializeDirty(): void {
    if (this.#dirtyRaw.size === 0) return;
    for (const [id, raw] of this.#dirtyRaw) {
      const copy = cloneJson(raw);
      this.#elements.set(id, copy);
      this.#outbox.set(id, copy);
    }
    this.#dirtyRaw.clear();
  }

  changed(view: View, elements: readonly unknown[], appState: Record<string, unknown>, files: Record<string, unknown>): void {
    const s = this.#state;
    const { edits, replaced } = this.#edits(view, elements);
    const settings = sceneSettings(appState);
    const settingsChanged = !sameSettings(settings, this.#settings);
    const busy = interacting(appState);
    view.pointerDown = pointerDown(appState);
    // The edits of a canvas the pane shows as editable count.
    const status = this.#status();
    if (s.kind !== 'ready' || status?.kind !== 'ready' || !status.editable || !canEditBoards(this.user)) {
      if (edits.length || settingsChanged) view.diverged = true;
      if (view.diverged && !busy) this.#restore(view);
      return;
    }
    const ended = this.#drawingShape && !busy;
    this.#drawingShape = busy;
    if (edits.length || settingsChanged) {
      if (!holds(s.role) && s.role.kind !== 'releasing') {
        s.role = { kind: 'claiming' };
        this.#claim();
        this.#emit();
      }
      const captureImage = (el: BoardElement) => {
        const fileId = imageOf(el);
        const file = fileId ? files[fileId] : undefined;
        if (fileId && !this.#files.has(fileId) && file && typeof file === 'object') this.#files.set(fileId, file as BoardFile);
        // An image goes to the hub as soon as it is drawn.
        if (fileId && !this.#onHub.has(fileId)) this.#upload(fileId);
      };
      let mirror: BoardElement[];
      if (busy) {
        // Defer deep-cloning high-frequency pointermove edits until #flush() / #bundle() / #data() / pointer-up.
        for (const el of edits) {
          this.#dirtyRaw.set(el.id, el);
          captureImage(el);
        }
        mirror = edits;
      } else {
        const copies = edits.map(cloneJson);
        for (const el of copies) {
          this.#dirtyRaw.delete(el.id);
          this.#elements.set(el.id, el);
          this.#outbox.set(el.id, el);
          captureImage(el);
        }
        mirror = copies;
      }
      if (settingsChanged) {
        this.#settings = settings;
        this.#outboxSettings = settings;
      }
      for (const other of this.#views) if (other !== view) this.#applyTo(other, mirror, settingsChanged ? this.#settings : undefined);
      // Its canvas keeps the deleted copies too, so that undoing the
      // replacement restores the elements as a later version everywhere.
      if (replaced.length) this.#applyTo(view, replaced, undefined);
      this.#scheduleFlush();
    }
    // The pointer lifted, the text committed: materialize and send what was drawn at once.
    if (ended) {
      this.#materializeDirty();
      this.#flush(true);
    }
    if (!this.#anyPointerDown()) this.#maybeLetGo();
  }

  #clearOutbox(): void {
    this.#dirtyRaw.clear();
    this.#outbox.clear();
    this.#outboxSettings = undefined;
    if (this.#flushTimer !== undefined) clearTimeout(this.#flushTimer);
    this.#flushTimer = undefined;
  }

  #scheduleFlush(): void {
    if (this.#flushTimer !== undefined) return;
    const interval = this.#drawingShape ? DRAWING_INTERVAL_MS : STROKE_INTERVAL_MS;
    const wait = Math.max(0, this.#lastFlush + interval - performance.now(), STROKE_INTERVAL_MS);
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = undefined;
      this.#flush(false);
    }, wait);
  }

  /** An image drawn here is on its way to the hub. */
  #awaitingUpload(): boolean {
    for (const el of this.#outbox.values()) {
      const fileId = imageOf(el);
      if (fileId && !this.#onHub.has(fileId) && this.#files.has(fileId)) return true;
    }
    for (const el of this.#dirtyRaw.values()) {
      const fileId = imageOf(el);
      if (fileId && !this.#onHub.has(fileId) && this.#files.has(fileId)) return true;
    }
    return false;
  }

  /** Sends what this window drew now rather than at the next frame. */
  flush(): void {
    this.#flush(true);
  }

  /** Sends what this window drew, while it draws; an element waits for its image. */
  #flush(now: boolean): void {
    if (now) {
      if (this.#flushTimer !== undefined) {
        clearTimeout(this.#flushTimer);
        this.#flushTimer = undefined;
      }
      this.#materializeDirty();
    }
    const s = this.#state;
    if (s.kind !== 'ready' || !(s.role.kind === 'drawing' || (s.role.kind === 'releasing' && !s.role.sent))) return;
    if (!canEditBoards(this.user)) return;
    this.#materializeDirty();
    const ready: BoardElement[] = [];
    for (const el of this.#outbox.values()) {
      const fileId = imageOf(el);
      if (fileId && !this.#onHub.has(fileId) && this.#files.has(fileId)) this.#upload(fileId);
      else ready.push(el);
    }
    if (!ready.length && !this.#outboxSettings) return;
    for (const el of ready) this.#outbox.delete(el.id);
    const batch: Batch = {
      n: nextN++,
      elements: ready,
      // All of the settings: one left at its default replaces what the board had.
      ...(this.#outboxSettings ? { settings: persistentAppState(this.#outboxSettings) } : {}),
      sent: performance.now(),
      applied: false,
    };
    this.#outboxSettings = undefined;
    this.#lastFlush = batch.sent;
    this.#pending.push(batch);
    this.#send({
      t: LiveRequestType.Stroke,
      n: batch.n,
      elements: batch.elements,
      ...(batch.settings ? { appState: batch.settings } : {}),
    });
    this.#checkOverdue();
  }

  /** Makes what was drawn and not sent a batch of its own, sent again
   * when the window may draw again. */
  #bundle(): void {
    this.#materializeDirty();
    if (!this.#outbox.size && !this.#outboxSettings) return;
    const batch: Batch = {
      n: nextN++,
      elements: [...this.#outbox.values()],
      ...(this.#outboxSettings ? { settings: persistentAppState(this.#outboxSettings) } : {}),
      sent: performance.now(),
      applied: false,
    };
    this.#clearOutbox();
    this.#pending.push(batch);
    this.#checkOverdue();
  }

  #upload(fileId: string): void {
    const file = this.#files.get(fileId);
    if (!file || this.#uploading.has(fileId)) return;
    this.#uploading.add(fileId);
    whiteboardApi.putFile(this.boardId, file).then(
      () => {
        this.#uploading.delete(fileId);
        if (this.#state.kind === 'closed') return;
        this.#onHub.add(fileId);
        this.#flush(true);
        this.#maybeLetGo();
        this.#leaveIfUnseen();
      },
      (error: unknown) => {
        this.#uploading.delete(fileId);
        // Offline: the image goes again after the reconnect.
        if (this.#state.kind === 'closed' || !useStore.getState().connected) return;
        const tooLarge = error instanceof WhiteboardError && error.code === WhiteboardCode.PayloadTooLarge;
        if (tooLarge) this.#notice = 'too_large';
        else useStore.getState().toast(whiteboardErrorText(error), undefined, undefined, 'error');
        // Only the image's elements go; the rest is sent as usual.
        for (const el of [...this.#outbox.values()])
          if (el.fileId === fileId) {
            this.#outbox.delete(el.id);
            this.#elements.delete(el.id);
          }
        for (const el of [...this.#dirtyRaw.values()])
          if (el.fileId === fileId) {
            this.#dirtyRaw.delete(el.id);
            this.#elements.delete(el.id);
          }
        for (const view of this.#views) this.#resetView(view, false);
        this.#emit();
        this.#flush(true);
        this.#maybeLetGo();
        this.#leaveIfUnseen();
      },
    );
  }

  #fetchFiles(elements: readonly BoardElement[]): void {
    for (const el of elements) {
      const fileId = imageOf(el);
      if (!fileId || this.#files.has(fileId) || this.#uploading.has(fileId)) continue;
      this.#uploading.add(fileId);
      whiteboardApi.getFile(this.boardId, fileId).then(
        (file) => {
          this.#uploading.delete(fileId);
          if (this.#state.kind === 'closed') return;
          this.#files.set(fileId, file);
          this.#onHub.add(fileId);
          for (const view of this.#views) this.#onCanvas(view, (canvas) => canvas.addFiles([file]));
        },
        () => this.#uploading.delete(fileId),
      );
    }
  }

  // ---- the canvases -----------------------------------------------------

  scene(view: View): WhiteboardData {
    view.rev = this.#rev;
    return this.#data();
  }

  #data(): WhiteboardData {
    this.#materializeDirty();
    // Shallow-copy immutable file records so multi-MB data URLs are not deep-cloned.
    const files: Record<string, BoardFile> = {};
    for (const [id, file] of this.#files) files[id] = { ...file };
    return {
      elements: cloneJson([...this.#elements.values()].filter((el) => el.isDeleted !== true)),
      appState: cloneJson(this.#settings),
      files,
    };
  }

  attach(view: View, handle: CanvasHandle | undefined): void {
    view.canvas = handle ? { kind: 'mounting', handle } : { kind: 'none' };
    if (!handle) {
      view.rev = -1;
      view.pointerDown = false;
    }
  }

  restored(view: View, elements: readonly unknown[]): void {
    if (view.canvas.kind !== 'mounting') return;
    view.canvas = { kind: 'live', handle: view.canvas.handle };
    view.seen = new Map(elements.filter(isBoardElement).map((el) => [el.id, versionOf(el)]));
    // What reached the board while it mounted.
    if (view.rev !== this.#rev) this.#resetView(view, false);
  }

  /** Runs fn on the view's canvas; one still mounting catches up when it reported its scene. */
  #onCanvas(view: View, fn: (canvas: CanvasHandle) => void): void {
    const canvas = liveCanvas(view);
    if (canvas) fn(canvas);
    else view.rev = -1;
  }

  #readBack(view: View, ids?: ReadonlySet<string>): void {
    const canvas = liveCanvas(view);
    if (!canvas) return;
    for (const el of canvas.elements()) {
      if (!isBoardElement(el) || (ids && !ids.has(el.id))) continue;
      view.seen.set(el.id, versionOf(el));
      const mine = this.#dirtyRaw.get(el.id) ?? this.#elements.get(el.id);
      if (mine && versionOf(mine) !== versionOf(el)) view.diverged = true;
    }
  }

  #applyTo(view: View, elements: BoardElement[], settings: Record<string, unknown> | undefined): void {
    this.#onCanvas(view, (canvas) => {
      canvas.apply(elements.map(cloneJson), settings ? persistentAppState(settings) : undefined);
      this.#readBack(view, new Set(elements.map((el) => el.id)));
    });
  }

  #resetView(view: View, forget: boolean): void {
    view.diverged = false;
    this.#onCanvas(view, (canvas) => {
      view.rev = this.#rev;
      const data = this.#data();
      canvas.addFiles(Object.values(data.files ?? {}) as BoardFile[]);
      canvas.reset(data, forget);
      view.seen = new Map();
      this.#readBack(view);
      view.diverged = false;
    });
  }

  /** A view-only canvas shows the board as it is again. */
  #restore(view: View): void {
    const canvas = liveCanvas(view);
    if (!canvas) return;
    canvas.reset(this.#data(), true);
    view.seen = new Map();
    this.#readBack(view);
    view.diverged = false;
  }

  #endTextEditing(): void {
    for (const view of this.#views) liveCanvas(view)?.endTextEditing();
  }

  // ---- strokes not acknowledged ------------------------------------------

  #checkOverdue(): void {
    if (this.#overdueTimer !== undefined) clearTimeout(this.#overdueTimer);
    this.#overdueTimer = undefined;
    const oldest = this.#pending[0]?.sent;
    if (oldest === undefined) return this.#report(false);
    const wait = oldest + ACK_OVERDUE_MS - performance.now();
    if (wait <= 0) return this.#report(true);
    this.#report(false);
    this.#overdueTimer = setTimeout(() => this.#checkOverdue(), wait);
  }

  /** Strokes the hub has not stored for a while: closing asks, and the board is view only. */
  #report(overdue: boolean): void {
    for (const { m, pane } of this.#reported) setUnsaved(m, pane, undefined);
    this.#reported = [];
    if (this.#overdue !== overdue) {
      this.#overdue = overdue;
      this.#emit();
    }
    if (!overdue) return;
    const panes = this.#views.size ? [...this.#views].map(({ m, pane }) => ({ m, pane })) : this.#lastPane ? [this.#lastPane] : [];
    const guard: UnsavedGuard = {
      name: boardTitleOf(this.boardId),
      resource: `whiteboard://${encodeURIComponent(this.boardId)}`,
      save: () => this.#deliver(),
    };
    for (const { m, pane } of panes) setUnsaved(m, pane, guard);
    this.#reported = panes;
  }

  /** Waits until the hub has acknowledged every stroke (the guard's save). */
  #deliver(): Promise<boolean> {
    this.#flush(true);
    if (this.#pending.length === 0) return Promise.resolve(true);
    const s = this.#state;
    if (s.kind !== 'ready' && s.kind !== 'joining' && s.kind !== 'reading') return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = (ok: boolean) => {
        clearTimeout(timer);
        this.#drained.delete(drained);
        resolve(ok);
      };
      const drained = () => done(this.#pending.length === 0);
      const timer = setTimeout(() => done(false), 10_000);
      this.#drained.add(drained);
    });
  }

  // ---- panes --------------------------------------------------------------

  acquire(m: string, pane: string): View {
    const reopen = this.#views.size === 0 && this.#rev > 0;
    const view: View = { m, pane, focused: false, canvas: { kind: 'none' }, rev: -1, seen: new Map(), diverged: false, pointerDown: false };
    this.#views.add(view);
    this.#lastPane = { m, pane };
    if (reopen && this.#state.kind !== 'gone') this.#open(false);
    if (this.#reported.length) this.#checkOverdue();
    return view;
  }

  releaseView(view: View): void {
    if (!this.#views.delete(view)) return;
    if (this.#views.size > 0) {
      if (this.#reported.length) this.#checkOverdue();
      this.#maybeLetGo();
      return;
    }
    // The last pane closed: what is left goes, and the window stops
    // showing the board; the connection stays until the hub has stored
    // this window's strokes.
    this.#leaveIfUnseen();
  }

  /** Without a pane, sends what is left (its images first) and stops
   * showing the board on the hub, letting go of drawing; goes once the
   * hub has stored its strokes. A claim or a resume waits for its answer. */
  #leaveIfUnseen(): void {
    if (this.#views.size > 0) return;
    const s = this.#state;
    if (s.kind === 'closed') return;
    if (s.kind === 'ready') {
      if (s.role.kind === 'claiming' || s.role.kind === 'resuming') return;
      this.#flush(true);
      if (this.#awaitingUpload()) return;
    }
    if (this.#listed) {
      this.#send({ t: LiveRequestType.Close });
      this.#listed = false;
    }
    if (this.#pending.length === 0 || s.kind === 'gone') this.#dispose();
  }

  /** The one end of a connection. */
  #dispose(): void {
    if (connections.get(keyOf(this.user, this.boardId)) === this) connections.delete(keyOf(this.user, this.boardId));
    if (this.#state.kind === 'reading') this.#state.abort.abort();
    this.#state = { kind: 'closed' };
    this.#clearOutbox();
    if (this.#overdueTimer !== undefined) clearTimeout(this.#overdueTimer);
    if (this.#letGoTimer !== undefined) clearTimeout(this.#letGoTimer);
    this.#report(false);
    this.#offConnected();
    this.#offActivation();
    this.#listeners.clear();
  }

  /** Drops the connection with whatever it holds (another identity, the plugin stopping). */
  drop(): void {
    if (this.#listed) this.#send({ t: LiveRequestType.Close });
    this.#listed = false;
    this.#pending = [];
    this.#dispose();
  }

  handle(view: View): BoardViewHandle {
    let released = false;
    return {
      boardId: this.boardId,
      subscribe: (listener) => {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
      },
      getSnapshot: () => this.#snapshot,
      scene: () => this.scene(view),
      attach: (canvas) => this.attach(view, canvas),
      restored: (elements) => this.restored(view, elements),
      changed: (elements, appState, files) => this.changed(view, elements, appState, files),
      take: () => {
        const s = this.#state;
        if (s.kind !== 'ready' || s.role.kind !== 'elsewhere') return;
        s.role = { kind: 'taking' };
        this.#send({ t: LiveRequestType.Take });
        this.#emit();
      },
      retry: () => {
        if (this.#state.kind === 'failed') this.#open(false);
      },
      flush: () => this.flush(),
      setFocused: (focused) => this.#focus(view, focused),
      dismissNotice: () => {
        this.#notice = undefined;
        this.#emit();
      },
      release: () => {
        if (released) return;
        released = true;
        view.canvas = { kind: 'none' };
        this.releaseView(view);
      },
    };
  }
}

/** Shows a board in a pane: the window's connection to it, shared by its panes. */
export function acquireBoard(boardId: string, user: string | null, m: string, pane: string): BoardViewHandle {
  const key = keyOf(user, boardId);
  let connection = connections.get(key);
  if (!connection) {
    connection = new BoardConnection(boardId, user);
    connections.set(key, connection);
  }
  return connection.handle(connection.acquire(m, pane));
}

/** Drops every connection (the plugin stopping); returns nothing to undo. */
export function dropBoards(): void {
  for (const connection of [...connections.values()]) connection.drop();
}

// Routes the hub's live board events to the window's connections.
onLiveEvents((e) => {
  for (const connection of [...connections.values()]) if (connection.boardId === e.board) connection.event(e);
});

// The hub's announcements: a version it stored, and a deletion (only the
// hub's answer that it has no such board ends a board here).
useWhiteboards.subscribe((next, prev) => {
  if (next.lastChange !== prev.lastChange)
    for (const [id, change] of Object.entries(next.lastChange))
      if (change !== prev.lastChange[id] && change.version !== undefined)
        for (const connection of [...connections.values()]) if (connection.boardId === id) connection.heard(change.version);
  if (next.deleted !== prev.deleted)
    for (const id of Object.keys(next.deleted))
      if (!prev.deleted[id]) for (const connection of [...connections.values()]) if (connection.boardId === id) connection.gone();
});

// Strokes queued under an earlier identity go with it.
useAccess.subscribe((next) => {
  for (const connection of [...connections.values()]) if (connection.user !== next.user) connection.drop();
});

// A window closing unmounts nothing: what was drawn goes now.
mainWindow().addEventListener('pagehide', () => {
  for (const connection of connections.values()) connection.flush();
});
