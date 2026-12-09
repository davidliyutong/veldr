// Closing the main window (also quitting) while its page has panes with
// unsaved changes: the page asks the user itself, listing the files with
// where each is and a way to show each, and answers. The window stays
// until then. The page's answer never waives an objection to unloading:
// once the page answered Close it withdraws its own, and any other frame's
// (a VS Code window's) still gets the native question
// (will-prevent-unload). A page that does not take the question within
// ACK_MS (one that hangs), or a second close or quit while the page asks
// (a page that does not answer), goes to that native question at once.
// A system shutdown never waits.
//
// Switching the main window to another hub replaces the app's windows
// without closing them the usual way (their pages go with them): the
// switch asks each page first (confirm, reason 'switch'), one at a time
// (confirmAll), and happens only once every page has let go. A page that
// stays (Cancel, a failed save, Show) cancels the whole switch, and every
// window stays as it was.

import { decodeEndpointParams, type CloseAnswer } from '../../web/src/host/contract';

/** How long the page has to say it shows the question. */
export const ACK_MS = 3000;

export type { CloseAnswer };

export function isCloseAnswer(v: unknown): v is CloseAnswer {
  return decodeEndpointParams('closeConfirm.answer', v).ok;
}

/** The page's count of panes with unsaved changes, when it is one:
 * an integer from 0 to 10000. */
export function parseUnsaved(v: unknown): number | undefined {
  const res = decodeEndpointParams('closeConfirm.setUnsaved', v);
  return res.ok ? res.value : undefined;
}

/** What the question is for: closing the window (also quitting), or a hub
 * switch replacing it. */
export type AskPurpose = 'close' | 'switch';

export interface CloseGuardHost {
  /** Asks the page (channels.closeRequest), with the window in front. */
  ask(purpose: AskPurpose): void;
  /** Closes the window again (unless it is gone). */
  close(): void;
  /** The close was cancelled: a quit that waited on it does not go on. */
  cancelled(): void;
  /** A page that did not take a switch's question: the user decides,
   * natively, whether its unsaved changes may go (none: they may not). */
  confirmNative?(): Promise<boolean>;
  /** A run without a person (main/unattended.ts): unsaved changes go without
   * asking the page, whose question nobody would answer. */
  unattended?(): boolean;
  setTimer(fn: () => void, ms: number): () => void;
}

export interface CloseGuard {
  /** The page's count of panes with unsaved changes. */
  setUnsaved(n: number): void;
  /** Whether the page currently reports any unsaved changes. */
  hasUnsaved(): boolean;
  /** The window's close event: true lets it close now (on to the page's
   * objection to unloading, if any); false prevents it while the page
   * asks. With alwaysAsk, asks even when unsaved is 0 (for detached tab
   * windows that must close their tab before the window closes). A shutdown
   * is never held. */
  onClose(shutdown?: boolean, alwaysAsk?: boolean): boolean;
  /** Asks the page whether a hub switch may replace its window, without
   * closing it: true at once without unsaved changes, else once the page
   * answers Close (it saved them, or the user let them go); false when it
   * stays, when a question is open already, or when the window closes or
   * its page goes before it answers. */
  confirm(): Promise<boolean>;
  /** The page's answer to the question. */
  answer(a: CloseAnswer): void;
  /** The page is gone or another one loaded: nothing it said holds, and a
   * quit or switch waiting on its answer does not go on. */
  reset(): void;
}

export function closeGuard(host: CloseGuardHost): CloseGuard {
  let unsaved = 0;
  let asking = false;
  let acked = false;
  // The next close goes through: the page answered Close, or it did not
  // take the question (the native question decides).
  let through = false;
  let stopTimer: (() => void) | undefined;
  // The switch waiting on the page's answer (confirm).
  let switching: ((ok: boolean) => void) | undefined;
  const stop = () => {
    stopTimer?.();
    stopTimer = undefined;
  };
  const settle = (ok: boolean) => {
    const done = switching;
    switching = undefined;
    done?.(ok);
  };
  return {
    setUnsaved(n) {
      unsaved = n;
    },
    hasUnsaved() {
      return unsaved > 0;
    },
    onClose(shutdown = false, alwaysAsk = false) {
      if (switching) {
        // Closed while the page is asked about a switch: no switch, and the
        // close goes on to the native question, as a second close does.
        asking = false;
        stop();
        settle(false);
        return true;
      }
      if (shutdown || (!alwaysAsk && unsaved === 0)) return true;
      if (!alwaysAsk && host.unattended?.()) return true;
      if (through) {
        through = false;
        return true;
      }
      if (asking) {
        // Closed again while the page asks: the native question, which the
        // page cannot hold.
        asking = false;
        stop();
        return true;
      }
      asking = true;
      acked = false;
      host.ask('close');
      stopTimer = host.setTimer(() => {
        stopTimer = undefined;
        if (!asking || acked) return;
        asking = false;
        through = true;
        host.close();
      }, ACK_MS);
      return false;
    },
    confirm() {
      if (unsaved === 0) return Promise.resolve(true);
      if (host.unattended?.()) return Promise.resolve(true);
      if (asking) return Promise.resolve(false);
      asking = true;
      acked = false;
      const answered = new Promise<boolean>((resolve) => (switching = resolve));
      host.ask('switch');
      stopTimer = host.setTimer(() => {
        stopTimer = undefined;
        if (!asking || acked || !switching) return;
        asking = false;
        const done = switching;
        switching = undefined;
        (host.confirmNative?.() ?? Promise.resolve(false)).then(done, () => done(false));
      }, ACK_MS);
      return answered;
    },
    answer(a) {
      if (!asking) return;
      if (a === 'asking') {
        acked = true;
        stop();
        return;
      }
      asking = false;
      stop();
      if (switching) {
        settle(a === 'close');
        return;
      }
      if (a === 'close') {
        through = true;
        host.close();
      } else host.cancelled();
    },
    reset() {
      stop();
      if (asking && !switching) host.cancelled();
      settle(false);
      unsaved = 0;
      asking = acked = through = false;
    },
  };
}

/** Asks the pages of the windows a hub switch replaces, one at a time and
 * those with unsaved changes first, whether they may go: true once every
 * one has let go; false at the first that stays, without asking the rest
 * (the switch does not happen). */
export async function confirmAll(guards: readonly CloseGuard[]): Promise<boolean> {
  const order = [...guards].sort((a, b) => Number(b.hasUnsaved()) - Number(a.hasUnsaved()));
  for (const g of order) if (!(await g.confirm())) return false;
  return true;
}
