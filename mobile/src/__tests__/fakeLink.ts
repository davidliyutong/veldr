// A MobileOpLink the tests drive by hand: it records each operation the
// client executes and settles it when the test says so.
import { HubOpError, LinkLostError, type MobileOpEvent, type MobileOpLink } from '../ops/hubLink.ts';
import type { MobileAllowedOp } from '../ops/allowlist.ts';

export interface SentOp {
  readonly op: MobileAllowedOp;
  readonly params: Readonly<Record<string, unknown>>;
  /** The read's AbortSignal, when it was given one. */
  readonly signal?: AbortSignal;
  resolve(result?: unknown): void;
  refuse(code: string): void;
  /** The Hub could not say how it ended (its answer was lost). */
  lose(reason: string): void;
}

export interface FakeLink {
  readonly link: MobileOpLink;
  readonly sent: SentOp[];
  emit(ev: MobileOpEvent): void;
  /** The session ends: every operation not settled fails with LinkLostError. */
  disconnect(reason?: string): void;
}

export function createFakeLink(): FakeLink {
  let closed = false;
  const sent: SentOp[] = [];
  const pending = new Set<(e: Error) => void>();
  const eventFns = new Set<(ev: MobileOpEvent) => void>();
  const closeFns = new Set<(reason: string) => void>();
  const disconnect = (reason = 'network_drop') => {
    if (closed) return;
    closed = true;
    for (const fn of [...closeFns]) fn(reason);
    for (const fail of [...pending]) fail(new LinkLostError(reason));
    pending.clear();
  };
  const link: MobileOpLink = {
    execute(op, params, signal) {
      if (closed) return Promise.reject(new LinkLostError('closed'));
      return new Promise((resolve, reject) => {
        pending.add(reject);
        sent.push({
          op,
          params,
          ...(signal ? { signal } : {}),
          resolve(result) {
            pending.delete(reject);
            resolve(result);
          },
          refuse(code) {
            pending.delete(reject);
            reject(new HubOpError(code));
          },
          lose(reason) {
            pending.delete(reject);
            reject(new LinkLostError(reason));
          },
        });
      });
    },
    onEvent(fn) {
      eventFns.add(fn);
    },
    onClose(fn) {
      closeFns.add(fn);
    },
    close(reason) {
      disconnect(reason);
    },
  };
  return {
    link,
    sent,
    emit(ev) {
      for (const fn of [...eventFns]) fn(ev);
    },
    disconnect,
  };
}
