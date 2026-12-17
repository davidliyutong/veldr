// Shared types and error classes for the Mobile PWA Hub operation link.
import type { MOBILE_OP_SET_VERSION, MobileOpName } from './table.ts';

export type MobileOpEventName =
  | 'machines.update'
  | 'settings.update'
  | 'inbox.update'
  | 'agent.update'
  | 'chat.attached'
  | 'chat.event'
  | 'terminal.update'
  | 'terminal.attached'
  | 'terminal.output'
  | 'terminal.resize'
  | 'session.notice';

export interface MobileOpEvent {
  readonly v: typeof MOBILE_OP_SET_VERSION;
  readonly event: MobileOpEventName;
  readonly data: Record<string, unknown>;
}

/** What carries mobile operations to a Hub (HubOpsLink; a fake in tests). */
export interface MobileOpLink {
  /** Carries out op. Operations on one terminal or one chat reach the Hub in
   * the order they were executed. A read given a signal is ended when it
   * aborts (the Hub is told to end the request). */
  execute(op: MobileOpName, params: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<unknown>;
  onEvent(fn: (ev: MobileOpEvent) => void): void;
  onClose(fn: (reason: string) => void): void;
  close(reason?: string): void;
}

/** The Hub refused an operation: it was not carried out. */
export class HubOpError extends Error {
  readonly code: string;
  readonly status?: number;

  constructor(code: string, message?: string, status?: number) {
    super(message || code);
    this.name = 'HubOpError';
    this.code = code;
    this.status = status;
  }
}

/** The outcome of an operation is unknown: the session ended before the
 * Hub answered, or the Hub says the answer was lost. */
export class LinkLostError extends Error {
  readonly code = 'outcome_unknown' as const;

  constructor(message: string) {
    super(message);
    this.name = 'LinkLostError';
  }
}

export interface HubOpsLinkOptions {
  /** The paired Hub's id (its virtual host on the session). */
  readonly hubId: string;
  readonly slug?: string;
  /** How long a terminal operation waits for the machine's terminal core. */
  readonly readyTimeoutMs?: number;
  /** How long a terminal call or a chat command waits for its answer. */
  readonly answerTimeoutMs?: number;
}
