// @state board-sessions | Hub and board id | windows' strokes, claims, page closes, deletion | apply strokes in order and store them before acknowledging | end with the last window showing the board, after a final write | Live whiteboards
// The live session of each open board (docs/features/51-whiteboard.md):
// the scene as last drawn, the order of strokes, the windows showing the
// board and the one window that may draw. Only a session writes a board's
// scene, into the board's row, at most every writeIntervalMs while someone
// draws and at once when the drawing window lets go or the hub stops; a
// window's strokes are acknowledged only once a write included them.
//
// A window is its /ws page plus the token it made when it started, so that
// it is known again after a reconnect. Locks live only here: a hub restart
// ends them, and a page that closes lets go of its own.
import { randomBytes } from 'node:crypto';
import type { Page } from '../../../backend/plugin-api/channels.ts';
import type { Logger } from '../../../backend/plugin-api/log.ts';
import type { BoardFile, Drawer, LiveEvent, LivePosition, StrokeRefusal } from '../shared/contract.ts';
import { isElement, LiveScene, sceneAppState } from './scene.ts';
import type { WhiteboardPersistence, WhiteboardRecord } from './types.ts';

interface LiveBoardsOptions {
  store: WhiteboardPersistence;
  maxPayloadBytes: number;
  now(): number;
  logger: Logger;
  /** Sends one page an event of a board. */
  send(page: Page, event: LiveEvent): void;
  /** A write stored a board's scene as version at updatedAt (the board list's change event). */
  stored(board: string, version: number, updatedAt: number): void;
  /** A window began to draw on a board (the audit log). */
  drew(page: Page, board: string): void;
  /** At least this long between two writes of a board while someone draws. */
  writeIntervalMs: number;
  /** How long a drawing window has to let go when another window takes over. */
  handoverMs: number;
  /** Waits between failed writes, the last repeated. */
  retryMs: readonly number[];
}

interface Viewer {
  readonly page: Page;
  /** The window: its device and its token. */
  readonly window: string;
  readonly device: string;
}

/** Who may draw. During a hand-over the drawing window may still send what
 * it has until it lets go or the deadline passes. */
type Lock =
  | { readonly kind: 'free' }
  | { readonly kind: 'held'; readonly by: Viewer }
  | { readonly kind: 'handing'; readonly by: Viewer; readonly to: Viewer; readonly deadline: ReturnType<typeof setTimeout> };

type Writes =
  | { readonly kind: 'idle' }
  | { readonly kind: 'waiting'; readonly timer: ReturnType<typeof setTimeout> }
  /** soon: write again at once when this write ends. */
  | { readonly kind: 'writing'; done: Promise<void>; soon: boolean };

type Phase =
  | { readonly kind: 'loading'; readonly loaded: Promise<void> }
  | { readonly kind: 'open'; readonly scene: LiveScene; lock: Lock; writes: Writes; failures: number }
  | { readonly kind: 'ended' };

/** A window's own strokes in a session: the last applied and the last
 * stored, and its page to acknowledge them to, also once it no longer
 * shows the board. */
interface WindowStrokes {
  applied: number;
  stored: number;
  page: Page;
}

/** The last stroke a write stored, kept across sessions: a window that
 * drew it can carry on from there when it comes back. */
interface LastStored {
  readonly window: string;
  readonly n: number;
  readonly version: number;
}

const deviceOf = (page: Page): string => (page.deviceId ? `device:${page.deviceId}` : 'desktop');

function drawerFor(lock: Lock, viewer: Viewer): Drawer {
  if (lock.kind === 'free') return { kind: 'nobody' };
  const by = lock.by;
  if (by.window === viewer.window) return { kind: 'you' };
  if (by.device === viewer.device) return { kind: 'here' };
  return by.page.deviceId ? { kind: 'elsewhere', device: by.page.deviceId } : { kind: 'elsewhere' };
}

class LiveBoard {
  readonly session = randomBytes(9).toString('base64url');
  phase: Phase;
  readonly viewers = new Map<Page, Viewer>();
  readonly windows = new Map<string, WindowStrokes>();
  seq = 0;
  storedSeq = 0;
  version = 0;
  /** The window and number of the last stroke applied. */
  head?: { readonly window: string; readonly n: number };

  readonly id: string;
  readonly #boards: LiveBoards;
  readonly #o: LiveBoardsOptions;

  constructor(id: string, boards: LiveBoards, o: LiveBoardsOptions) {
    this.id = id;
    this.#boards = boards;
    this.#o = o;
    this.phase = { kind: 'loading', loaded: this.#load() };
  }

  async #load(): Promise<void> {
    let record: WhiteboardRecord | undefined;
    try {
      record = await this.#o.store.get(this.id);
    } catch (e) {
      if (this.phase.kind !== 'loading') return;
      const code = (e as { code?: unknown }).code;
      this.#end({ t: 'unavailable', board: this.id, code: typeof code === 'string' ? code : 'io' });
      return;
    }
    if (this.phase.kind !== 'loading') return;
    if (!record) {
      this.#end({ t: 'gone', board: this.id });
      return;
    }
    this.version = record.version;
    this.phase = {
      kind: 'open',
      scene: new LiveScene(record.data, this.#o.maxPayloadBytes),
      lock: { kind: 'free' },
      writes: { kind: 'idle' },
      failures: 0,
    };
    for (const viewer of this.viewers.values()) this.#joined(viewer);
    if (this.viewers.size === 0) this.#endWhenIdle();
  }

  #joined(viewer: Viewer): void {
    if (this.phase.kind !== 'open') return;
    const own = this.windows.get(viewer.window);
    const last = this.#boards.last.get(this.id);
    const resumed = !own && this.seq === 0 && last?.window === viewer.window ? last.n : undefined;
    this.#o.send(viewer.page, {
      t: 'joined',
      board: this.id,
      at: { session: this.session, seq: this.seq },
      version: this.version,
      by: drawerFor(this.phase.lock, viewer),
      ...(own ? { applied: own.applied, stored: own.stored } : resumed !== undefined ? { applied: resumed, stored: resumed } : {}),
    });
  }

  open(page: Page, token: string): void {
    // A page opening the board again stays the viewer a lock may name.
    const viewer: Viewer = this.viewers.get(page) ?? { page, window: `${deviceOf(page)}|${token}`, device: deviceOf(page) };
    this.viewers.set(page, viewer);
    const own = this.windows.get(viewer.window);
    if (own) own.page = page;
    this.#joined(viewer);
  }

  /** Whether a window's scene is the session's, but for its own strokes
   * not yet applied: it saw the latest stroke, or drew it itself, or
   * nothing was drawn since the version it knows was stored (a session
   * the hub started again, after a restart too). */
  #upToDate(viewer: Viewer, at: LivePosition, version: number | undefined): boolean {
    if (at.session === this.session && at.seq === this.seq) return true;
    if (this.head?.window === viewer.window) return true;
    if (this.seq === 0 && version === this.version) return true;
    const last = this.#boards.last.get(this.id);
    return this.seq === 0 && last?.window === viewer.window && last.version === this.version;
  }

  #appliedOf(viewer: Viewer): number | undefined {
    const own = this.windows.get(viewer.window)?.applied;
    if (own !== undefined) return own;
    const last = this.#boards.last.get(this.id);
    return this.seq === 0 && last?.window === viewer.window ? last.n : undefined;
  }

  #grant(phase: Extract<Phase, { kind: 'open' }>, viewer: Viewer): void {
    if (phase.lock.kind === 'handing') clearTimeout(phase.lock.deadline);
    const before = phase.lock;
    phase.lock = { kind: 'held', by: viewer };
    const applied = this.#appliedOf(viewer);
    this.#o.send(viewer.page, { t: 'claim', board: this.id, granted: true, seq: this.seq, ...(applied !== undefined ? { applied } : {}) });
    if (before.kind === 'free' || before.by.page !== viewer.page) this.#o.drew(viewer.page, this.id);
    this.#tellDrawing(viewer);
  }

  /** Tells each window who draws now (but the one told already). */
  #tellDrawing(except?: Viewer): void {
    if (this.phase.kind !== 'open') return;
    for (const viewer of this.viewers.values()) {
      if (viewer === except) continue;
      this.#o.send(viewer.page, { t: 'drawing', board: this.id, by: drawerFor(this.phase.lock, viewer), seq: this.seq });
    }
  }

  /** Drawing here: granted on a free board to a window that is up to date,
   * and handed over from another window of the same device. */
  claim(page: Page, at: LivePosition, version: number | undefined): void {
    const viewer = this.viewers.get(page);
    const phase = this.phase;
    const refuse = () => this.#o.send(page, { t: 'claim', board: this.id, granted: false });
    if (!viewer || phase.kind !== 'open') return refuse();
    const lock = phase.lock;
    if (lock.kind === 'handing') return refuse();
    if (lock.kind === 'held' && lock.by.window !== viewer.window) {
      if (lock.by.device !== viewer.device) return refuse();
      return this.#handOverTo(phase, lock.by, viewer);
    }
    if (!this.#upToDate(viewer, at, version)) return refuse();
    this.#grant(phase, viewer);
  }

  /** Draw Here: whoever draws is asked to let go first. */
  take(page: Page): void {
    const viewer = this.viewers.get(page);
    const phase = this.phase;
    if (!viewer || phase.kind !== 'open') return this.#o.send(page, { t: 'claim', board: this.id, granted: false });
    const lock = phase.lock;
    if (lock.kind === 'handing') {
      if (lock.to !== viewer) this.#o.send(page, { t: 'claim', board: this.id, granted: false });
      return;
    }
    if (lock.kind === 'free' || lock.by.window === viewer.window) return this.#grant(phase, viewer);
    this.#handOverTo(phase, lock.by, viewer);
  }

  /** The drawing window is asked to send what it has and let go; the window
   * taking over gets every stroke of it before the lock, so it draws on the
   * latest scene. */
  #handOverTo(phase: Extract<Phase, { kind: 'open' }>, by: Viewer, to: Viewer): void {
    const deadline = setTimeout(() => this.#handOver(), this.#o.handoverMs);
    phase.lock = { kind: 'handing', by, to, deadline };
    this.#o.send(by.page, { t: 'release', board: this.id });
  }

  /** The drawing window let go, or its time to do so ran out. */
  #handOver(): void {
    const phase = this.phase;
    if (phase.kind !== 'open' || phase.lock.kind !== 'handing') return;
    this.#writeSoon(phase);
    this.#grant(phase, phase.lock.to);
  }

  release(page: Page): void {
    const phase = this.phase;
    if (phase.kind !== 'open') return;
    const lock = phase.lock;
    if (lock.kind === 'handing' && lock.by.page === page) return this.#handOver();
    if (lock.kind !== 'held' || lock.by.page !== page) return;
    phase.lock = { kind: 'free' };
    this.#writeSoon(phase);
    this.#tellDrawing();
  }

  stroke(page: Page, n: number, elements: readonly unknown[], appState: unknown): void {
    const phase = this.phase;
    const refuse = (code: StrokeRefusal) => this.#o.send(page, { t: 'refused', board: this.id, n, code });
    if (phase.kind !== 'open' || phase.lock.kind === 'free' || phase.lock.by.page !== page) return refuse('not_drawing');
    const viewer = phase.lock.by;
    const changed = elements.filter(isElement);
    const settings = sceneAppState(appState);
    if (!phase.scene.apply(changed, settings).ok) return refuse('payload_too_large');
    this.seq++;
    this.head = { window: viewer.window, n };
    const own = this.windows.get(viewer.window);
    if (own) Object.assign(own, { applied: n, page });
    else this.windows.set(viewer.window, { applied: n, stored: 0, page });
    for (const other of this.viewers.values()) {
      if (other.page === page) continue;
      this.#o.send(other.page, {
        t: 'stroke',
        board: this.id,
        seq: this.seq,
        elements: changed,
        ...(settings ? { appState: settings } : {}),
      });
    }
    this.#scheduleWrite(phase);
  }

  putFile(file: BoardFile): 'ok' | 'too_large' | 'not_open' {
    if (this.phase.kind !== 'open') return 'not_open';
    return this.phase.scene.putFile(file) ? 'ok' : 'too_large';
  }

  file(id: string): BoardFile | undefined {
    return this.phase.kind === 'open' ? this.phase.scene.file(id) : undefined;
  }

  /** The window of page no longer shows the board; it lets go of drawing. */
  leave(page: Page): void {
    const viewer = this.viewers.get(page);
    if (!viewer) return;
    this.viewers.delete(page);
    const phase = this.phase;
    if (phase.kind === 'open') {
      const lock = phase.lock;
      if (lock.kind === 'handing' && lock.to === viewer) {
        clearTimeout(lock.deadline);
        phase.lock = { kind: 'held', by: lock.by };
        this.#o.send(lock.by.page, { t: 'drawing', board: this.id, by: { kind: 'you' }, seq: this.seq });
      } else if (lock.kind !== 'free' && lock.by.page === page) {
        if (lock.kind === 'handing') this.#handOver();
        else {
          phase.lock = { kind: 'free' };
          this.#writeSoon(phase);
          this.#tellDrawing();
        }
      }
    }
    if (this.viewers.size === 0) this.#endWhenIdle();
  }

  /** Writes writeIntervalMs after the first stroke not yet stored, so a
   * burst of strokes is one write and writes are at least that far apart. */
  #scheduleWrite(phase: Extract<Phase, { kind: 'open' }>): void {
    if (phase.writes.kind !== 'idle' || this.seq === this.storedSeq) return;
    phase.writes = { kind: 'waiting', timer: setTimeout(() => this.#write(phase), this.#o.writeIntervalMs) };
  }

  /** Writes at once, or right after the write under way. */
  #writeSoon(phase: Extract<Phase, { kind: 'open' }>): Promise<void> {
    const writes = phase.writes;
    if (writes.kind === 'writing') {
      writes.soon = true;
      return writes.done.then(() => (phase.writes.kind === 'writing' ? phase.writes.done : undefined));
    }
    if (writes.kind === 'waiting') clearTimeout(writes.timer);
    phase.writes = { kind: 'idle' };
    if (this.seq === this.storedSeq) return Promise.resolve();
    return this.#write(phase);
  }

  #write(phase: Extract<Phase, { kind: 'open' }>): Promise<void> {
    const seq = this.seq;
    const head = this.head;
    const applied = [...this.windows].map(([window, own]) => [window, own.applied] as const);
    const writes: Writes & { kind: 'writing' } = { kind: 'writing', done: Promise.resolve(), soon: false };
    writes.done = (async () => {
      let failed = false;
      try {
        const payload = phase.scene.toSavePayload();
        const res = await this.#o.store.save(this.id, {
          version: this.version,
          data: payload.data,
          ...(payload.unchangedFiles.length > 0 ? { unchangedFiles: payload.unchangedFiles } : {}),
          nowMs: this.#o.now(),
        });
        if (this.phase !== phase) return;
        if (!res.ok) {
          if (res.reason === 'not_found') return this.#end({ t: 'gone', board: this.id });
          // Only this session writes the scene: anything else is a fault
          // the windows recover from by opening the board again.
          this.#o.logger(`whiteboard ${this.id}: write refused (${res.reason})`);
          if (res.reason !== 'read_only') return this.#end({ t: 'unavailable', board: this.id, code: res.reason });
          failed = true;
          return;
        }
        phase.scene.markFilesPersisted(payload.persistedFiles);
        phase.failures = 0;
        this.version = res.board.version;
        this.storedSeq = seq;
        if (head) this.#boards.last.set(this.id, { window: head.window, n: head.n, version: this.version });
        for (const [window, n] of applied) {
          const own = this.windows.get(window);
          if (!own || own.stored >= n) continue;
          own.stored = n;
          this.#o.send(own.page, { t: 'saved', board: this.id, n, version: this.version });
        }
        this.#o.stored(this.id, this.version, res.board.updatedAt);
      } catch (e) {
        this.#o.logger(`whiteboard ${this.id}: write failed: ${(e as Error).message}`);
        failed = true;
      } finally {
        if (this.phase === phase) {
          const soon = writes.soon;
          phase.writes = { kind: 'idle' };
          if (failed) {
            const wait = this.#o.retryMs[Math.min(phase.failures, this.#o.retryMs.length - 1)];
            phase.failures++;
            if (this.seq !== this.storedSeq) phase.writes = { kind: 'waiting', timer: setTimeout(() => this.#write(phase), wait) };
          } else if (soon) void this.#writeSoon(phase);
          else this.#scheduleWrite(phase);
          if (this.viewers.size === 0) this.#endWhenIdle();
        }
      }
    })();
    phase.writes = writes;
    return writes.done;
  }

  /** Ends the session once it has stored what it holds, unless a window
   * opens the board meanwhile. */
  #endWhenIdle(): void {
    const phase = this.phase;
    if (phase.kind !== 'open' || this.viewers.size > 0) return;
    if (phase.lock.kind === 'handing') clearTimeout(phase.lock.deadline);
    phase.lock = { kind: 'free' };
    if (phase.writes.kind === 'writing') {
      phase.writes.soon = true;
      return;
    }
    if (this.seq !== this.storedSeq && phase.failures < this.#o.retryMs.length) {
      // A failed write waits for its retry, whose end comes back here.
      if (phase.writes.kind !== 'waiting' || phase.failures === 0) void this.#writeSoon(phase);
      return;
    }
    if (this.seq !== this.storedSeq) this.#o.logger(`whiteboard ${this.id}: ${this.seq - this.storedSeq} strokes not stored`);
    this.#end();
  }

  /** Ends the session: what it has not stored goes, its windows are told event. */
  #end(event?: LiveEvent): void {
    const phase = this.phase;
    if (phase.kind === 'ended') return;
    if (phase.kind === 'open') {
      if (phase.lock.kind === 'handing') clearTimeout(phase.lock.deadline);
      if (phase.writes.kind === 'waiting') clearTimeout(phase.writes.timer);
    }
    this.phase = { kind: 'ended' };
    this.#boards.forget(this);
    if (event) for (const viewer of this.viewers.values()) this.#o.send(viewer.page, event);
    this.viewers.clear();
  }

  /** The board was deleted: unstored strokes go with it. */
  deleted(): void {
    this.#end({ t: 'gone', board: this.id });
  }

  /** Stores what the session holds and ends it (the plugin turned off, the hub stopping). */
  async stop(event?: LiveEvent): Promise<void> {
    if (this.phase.kind === 'loading') await this.phase.loaded;
    const phase = this.phase;
    if (phase.kind === 'open') {
      if (phase.lock.kind === 'handing') clearTimeout(phase.lock.deadline);
      phase.lock = { kind: 'free' };
      await this.#writeSoon(phase).catch(() => {});
    }
    this.#end(event);
  }

  /** The board as the session has it, for GET /boards/:id. */
  async read(): Promise<{ data: WhiteboardRecord['data']; bytes: number; at: LivePosition } | undefined> {
    if (this.phase.kind === 'loading') await this.phase.loaded;
    if (this.phase.kind !== 'open') return undefined;
    return { data: this.phase.scene.toData(), bytes: this.phase.scene.bytes(), at: { session: this.session, seq: this.seq } };
  }
}

/** The live sessions of a hub's boards. */
export class LiveBoards {
  readonly #boards = new Map<string, LiveBoard>();
  /** Per board, kept until the board is deleted (at most one per board). */
  readonly last = new Map<string, LastStored>();

  readonly #o: LiveBoardsOptions;

  constructor(o: LiveBoardsOptions) {
    this.#o = o;
  }

  forget(board: LiveBoard): void {
    if (this.#boards.get(board.id) === board) this.#boards.delete(board.id);
  }

  get(id: string): LiveBoard | undefined {
    return this.#boards.get(id);
  }

  open(page: Page, id: string, token: string): void {
    let board = this.#boards.get(id);
    if (!board) {
      board = new LiveBoard(id, this, this.#o);
      this.#boards.set(id, board);
    }
    board.open(page, token);
  }

  /** The page closed: its windows' boards lose it as a viewer and its lock. */
  pageClosed(page: Page): void {
    for (const board of [...this.#boards.values()]) board.leave(page);
  }

  deleted(id: string): void {
    this.last.delete(id);
    this.#boards.get(id)?.deleted();
  }

  /** Stores and ends every session; event tells their windows why. */
  async stop(event?: (board: string) => LiveEvent): Promise<void> {
    await Promise.all([...this.#boards.values()].map((b) => b.stop(event?.(b.id))));
  }

  get size(): number {
    return this.#boards.size;
  }
}
