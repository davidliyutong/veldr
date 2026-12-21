// Where the user is in the app: a stack of places, the home list at its
// bottom (docs/features/53-mobile-pwa.md#navigation). A place is a page (the
// home list, a chat, a terminal) or a layer over one (the menu and its pages,
// the Hub switcher, the session's actions, the actions of unknown outcome).
// Each place entered is an entry of the browser's history, so that the back
// gesture leaves one place at a time and never the app from inside it; each
// entry holds the whole stack, so going back or forward by any number of
// entries, and reloading, shows the places as they were.
//
// This module knows no view: the pure transitions, and NavHistory, which
// keeps a stack in step with a History.

/** A page of the menu (the "⋯" of the home list) and the pages under it. */
export type MenuPage = 'root' | 'hubs' | 'hub' | 'pair' | 'notifications' | 'appearance' | 'colorTheme' | 'notOpen' | 'about';

export type NavEntry =
  | { readonly page: 'home' }
  | { readonly page: 'chat'; readonly machineId: string; readonly chatId: string }
  | { readonly page: 'terminal'; readonly machineId: string; readonly terminal: string }
  /** The menu's page; `hubId` names the Hub of the page `hub`. */
  | { readonly page: 'menu'; readonly menu: MenuPage; readonly hubId?: string; readonly pairingKey?: string }
  /** The paired Hubs, to switch to another. */
  | { readonly page: 'hubSwitcher' }
  /** The actions of the session page under it (a chat's, a terminal's), or
   * of a row of a list (`target`, held on the home list). */
  | { readonly page: 'sessionMenu'; readonly target?: RowTarget }
  /** The actions whose outcome is unknown, each sent again only by hand. */
  | { readonly page: 'uncertain' };

/** A row whose actions a sheet shows: a chat, a terminal (its agent's),
 * or what needs the user (`attention`, an item of the inbox); `list`, the
 * list whose rows are selected together that it is a row of (its sheet
 * offers Select). */
export interface RowTarget {
  readonly machineId: string;
  readonly chatId?: string;
  readonly terminal?: string;
  readonly attention?: string;
  readonly list?: 'home' | 'notOpen';
}

export type NavStack = readonly NavEntry[];

export const HOME: NavEntry = { page: 'home' };
export const HOME_STACK: NavStack = [HOME];

/** Whether an entry is a page of its own (the others are layers over the
 * page under them). */
export const isPage = (e: NavEntry): e is Extract<NavEntry, { page: 'home' | 'chat' | 'terminal' }> =>
  e.page === 'home' || e.page === 'chat' || e.page === 'terminal';

export function sameEntry(a: NavEntry, b: NavEntry): boolean {
  if (a.page !== b.page) return false;
  switch (a.page) {
    case 'chat':
      return b.page === 'chat' && a.machineId === b.machineId && a.chatId === b.chatId;
    case 'terminal':
      return b.page === 'terminal' && a.machineId === b.machineId && a.terminal === b.terminal;
    case 'menu':
      return b.page === 'menu' && a.menu === b.menu && a.hubId === b.hubId && a.pairingKey === b.pairingKey;
    case 'sessionMenu':
      return b.page === 'sessionMenu' && JSON.stringify(a.target ?? null) === JSON.stringify(b.target ?? null);
    default:
      return true;
  }
}

export const top = (stack: NavStack): NavEntry => stack[stack.length - 1] ?? HOME;

/** The page shown under the layers on top of it: the last page of the stack. */
export function basePage(stack: NavStack): Extract<NavEntry, { page: 'home' | 'chat' | 'terminal' }> {
  for (let i = stack.length - 1; i >= 0; i--) {
    const e = stack[i]!;
    if (isPage(e)) return e;
  }
  return { page: 'home' };
}

/** The layer shown over the page, if the top of the stack is one. */
export function overlay(stack: NavStack): Exclude<NavEntry, { page: 'home' | 'chat' | 'terminal' }> | null {
  const t = top(stack);
  return isPage(t) ? null : t;
}

/** The layer a row's sheet was opened from (Chats not open), shown under
 * the sheet as a page is, so that it stays as it was (where it was
 * scrolled, what it read, its selection): null when the top is no row's
 * sheet or lies right over the page. */
export function layerUnderSheet(stack: NavStack): Exclude<NavEntry, { page: 'home' | 'chat' | 'terminal' }> | null {
  const t = top(stack);
  if (t.page !== 'sessionMenu' || !t.target) return null;
  const under = stack[stack.length - 2];
  return under && !isPage(under) && under.page !== 'sessionMenu' ? under : null;
}

/** The stack with entry entered on top; the same stack when it is on top already. */
export function pushEntry(stack: NavStack, entry: NavEntry): NavStack {
  return sameEntry(top(stack), entry) ? stack : [...stack, entry];
}

/** The stack left down to depth (0: the home list alone). */
export function popTo(stack: NavStack, depth: number): NavStack {
  const d = Math.max(0, Math.min(depth, stack.length - 1));
  return stack.slice(0, d + 1);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && v !== '';
const MENU_PAGES: ReadonlySet<string> = new Set<MenuPage>([
  'root',
  'hubs',
  'hub',
  'pair',
  'notifications',
  'appearance',
  'colorTheme',
  'notOpen',
  'about',
]);

/** An entry read back (from a history entry); null for anything else. */
export function readEntry(v: unknown): NavEntry | null {
  if (!isObject(v)) return null;
  switch (v.page) {
    case 'home':
    case 'hubSwitcher':
    case 'uncertain':
      return { page: v.page };
    case 'sessionMenu': {
      const tg = v.target;
      if (!isObject(tg)) return { page: 'sessionMenu' };
      if (!text(tg.machineId)) return null;
      const target: RowTarget = {
        machineId: tg.machineId,
        ...(text(tg.chatId) ? { chatId: tg.chatId } : {}),
        ...(text(tg.terminal) ? { terminal: tg.terminal } : {}),
        ...(text(tg.attention) ? { attention: tg.attention } : {}),
        ...(tg.list === 'home' || tg.list === 'notOpen' ? { list: tg.list } : {}),
      };
      return { page: 'sessionMenu', target };
    }
    case 'chat':
      return text(v.machineId) && text(v.chatId) ? { page: 'chat', machineId: v.machineId, chatId: v.chatId } : null;
    case 'terminal':
      return text(v.machineId) && text(v.terminal) ? { page: 'terminal', machineId: v.machineId, terminal: v.terminal } : null;
    case 'menu':
      if (typeof v.menu !== 'string' || !MENU_PAGES.has(v.menu)) return null;
      return {
        page: 'menu',
        menu: v.menu as MenuPage,
        ...(text(v.hubId) ? { hubId: v.hubId } : {}),
        ...(text(v.pairingKey) ? { pairingKey: v.pairingKey } : {}),
      };
    default:
      return null;
  }
}

/** A stack read back: the home list at its bottom, each entry known; null
 * for anything else. */
export function readStack(v: unknown): NavStack | null {
  if (!Array.isArray(v) || v.length === 0) return null;
  const out: NavEntry[] = [];
  for (const raw of v) {
    const e = readEntry(raw);
    if (!e) return null;
    out.push(e);
  }
  return out[0]!.page === 'home' && !out.slice(1).some((e) => e.page === 'home') ? out : null;
}

/** The key of the app's state in a history entry's state. */
export const HISTORY_KEY = 'mobileNav';

/** The key of an active row selection in a history entry's state. */
export const SELECT_HISTORY_KEY = 'mobileSelect';

const HISTORY_BRANCH = 'mobileBranch';
const isSelectState = (state: unknown): boolean =>
  isObject(state) && typeof state[SELECT_HISTORY_KEY] === 'string' && state[SELECT_HISTORY_KEY] !== '';

/** What NavHistory needs of the browser's History (window.history). */
export interface HistoryLike {
  readonly state: unknown;
  pushState(data: unknown, unused: string, url?: string | null): void;
  replaceState(data: unknown, unused: string, url?: string | null): void;
  go(delta: number): void;
}

/** Keeps a stack in step with a History: entering a place pushes a history
 * entry holding the stack; the history's own moves (the back gesture, the
 * browser's buttons, go) set the stack their entry holds. */
export class NavHistory {
  private readonly history: HistoryLike;
  private readonly target: EventTarget;
  private readonly get: () => NavStack;
  private readonly set: (stack: NavStack) => void;
  private readonly onSelectExit?: () => void;
  // Browser traversals are asynchronous. Keep one in flight and apply
  // newer navigation to its destination, never to the departing hub.
  private pending?: { base: number; stack: NavStack; select?: string };
  private branch?: string;
  private selectDepth = 0;
  private readonly onPop = (ev: Event) => {
    const state = (ev as PopStateEvent).state as unknown;
    const stack = (isObject(state) && readStack(state[HISTORY_KEY])) || HOME_STACK;
    const pending = this.pending;
    const otherBranch = (isObject(state) ? state[HISTORY_BRANCH] : undefined) !== this.branch;
    if (otherBranch && !pending) {
      this.selectDepth = 0;
      this.history.replaceState(this.entryState(state, HOME_STACK), '');
      this.onSelectExit?.();
      this.set(HOME_STACK);
      return;
    }
    if (pending) {
      const depth = stack.length - 1 + Number(isSelectState(state));
      if (depth > pending.base) {
        this.history.go(pending.base - depth);
        return;
      }
      this.pending = undefined;
      if (otherBranch) this.history.replaceState(this.entryState(state, HOME_STACK), '');
      // The landing entry now exists. Record only the places entered
      // since Back was requested, in order, so Back still leaves one.
      for (let i = depth + 1; i < pending.stack.length; i++) {
        this.history.pushState(this.entryState(null, popTo(pending.stack, i)), '');
      }
      if (pending.select) this.history.pushState(this.entryState(null, pending.stack, pending.select), '');
      this.selectDepth = pending.select ? 1 : 0;
      if (!pending.select) this.onSelectExit?.();
      this.set(pending.stack);
      return;
    }
    const selecting = isSelectState(state);
    this.selectDepth = selecting ? 1 : 0;
    if (!selecting) this.onSelectExit?.();
    this.set(stack);
  };

  constructor(opts: {
    readonly history: HistoryLike;
    /** What fires `popstate` (window). */
    readonly target: EventTarget;
    readonly get: () => NavStack;
    readonly set: (stack: NavStack) => void;
    /** Called when Back pops out of a selection-mode history entry. */
    readonly onSelectExit?: () => void;
  }) {
    this.history = opts.history;
    this.target = opts.target;
    this.get = opts.get;
    this.set = opts.set;
    this.onSelectExit = opts.onSelectExit;
  }

  /** Begins keeping the stack: the history's entry is the stack it holds
   * (a reload shows the places again), else the home list, with the places
   * of initial (a deep link, the place kept from the last start) entered
   * above it. url replaces the address shown (a deep link's, read). */
  start(initial: NavStack = HOME_STACK, url?: string): NavStack {
    const state = this.history.state;
    this.branch = isObject(state) && typeof state[HISTORY_BRANCH] === 'string' ? state[HISTORY_BRANCH] : undefined;
    const kept = isObject(state) ? readStack(state[HISTORY_KEY]) : null;
    this.selectDepth = 0;
    this.pending = undefined;
    this.target.addEventListener('popstate', this.onPop);
    if (kept && initial.length <= 1) {
      if (url !== undefined || isSelectState(state)) this.history.replaceState(this.entryState(state, kept), '', url);
      this.set(kept);
      return kept;
    }
    this.history.replaceState(this.entryState(state, HOME_STACK), '', url);
    let stack: NavStack = HOME_STACK;
    for (const e of initial.slice(1)) {
      stack = pushEntry(stack, e);
      this.history.pushState(this.entryState(null, stack), '');
    }
    this.set(stack);
    return stack;
  }

  stop(): void {
    this.target.removeEventListener('popstate', this.onPop);
  }

  /** Forward must not attach an earlier hub's terminal on this hub, even
   * if the two addresses are identical. Keep identifiers out of history. */
  changeHub(): void {
    this.branch = crypto.randomUUID();
    this.backTo(0);
    if (!this.pending) this.history.replaceState(this.entryState(this.history.state, HOME_STACK), '');
  }

  /** Records entering row selection as a history entry over the current page
   * so Android's back exits selection instead of leaving the page or app. */
  pushSelect(list: string): void {
    if (this.pending) {
      this.pending.select = list;
      return;
    }
    if (this.selectDepth > 0) {
      this.history.replaceState(this.entryState(this.history.state, this.get(), list), '');
      return;
    }
    this.selectDepth = 1;
    this.history.pushState(this.entryState(null, this.get(), list), '');
  }

  /** Drops the selection history entry when selection ended without Back
   * (Cancel, or an action completed on the selected rows). */
  popSelect(): void {
    if (this.pending) {
      this.pending.select = undefined;
      return;
    }
    if (this.selectDepth > 0) this.back();
  }

  /** Enters entry: a history entry of its own. */
  push(entry: NavEntry): void {
    const cur = this.pending?.stack ?? this.get();
    const next = pushEntry(cur, entry);
    if (next === cur) return;
    if (this.pending) {
      this.pending.stack = next;
      if (this.pending.select) {
        this.pending.select = undefined;
        this.onSelectExit?.();
      }
      this.set(next);
      return;
    }
    if (this.selectDepth > 0) {
      this.selectDepth = 0;
      this.onSelectExit?.();
      this.history.replaceState(this.entryState(null, next), '');
    } else {
      this.history.pushState(this.entryState(null, next), '');
    }
    this.set(next);
  }

  /** Leaves the place on top, as the back gesture does. */
  back(): void {
    this.backTo(this.depth() - 1);
  }

  /** Leaves every place down to depth (0: the home list). */
  backTo(depth: number): void {
    const from = this.depth();
    const to = Math.max(0, depth);
    if (to >= from) return;
    if (this.pending) {
      this.pending.base = Math.min(this.pending.base, to);
      this.pending.stack = popTo(this.pending.stack, to);
      this.pending.select = undefined;
      this.set(this.pending.stack);
      return;
    }
    const stack = popTo(this.get(), to);
    this.pending = { base: to, stack };
    this.selectDepth = 0;
    this.history.go(to - from);
  }

  /** The depth shown, or the one a traversal under way leads to. */
  private depth(): number {
    return this.pending ? this.pending.stack.length - 1 + Number(!!this.pending.select) : this.get().length - 1 + this.selectDepth;
  }

  /** The history entry's state with the stack, keeping what others put there. */
  private entryState(state: unknown, stack: NavStack, select?: string): Record<string, unknown> {
    const out: Record<string, unknown> = { ...(isObject(state) ? state : {}), [HISTORY_KEY]: stack };
    if (this.branch) out[HISTORY_BRANCH] = this.branch;
    if (select) out[SELECT_HISTORY_KEY] = select;
    else delete out[SELECT_HISTORY_KEY];
    return out;
  }
}
