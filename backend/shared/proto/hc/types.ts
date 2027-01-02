// herdr-core's API types (protocol generation 1).
import type { TerminalSync, Display } from '../../../../packages/hub-contract/src/terminal.ts';

/** A JSON-RPC error from the core. kind is stable ("not_found", "conflict",
 * "unavailable", "needs_framed"…); message and hint are the core's English
 * text and are not shown to users. */
export class HCError extends Error {
  readonly code: number;
  readonly rpcMessage: string;
  readonly kind: string;
  readonly hint: string;

  constructor(code: number, rpcMessage: string, kind: string, hint: string) {
    super(kind ? `hc: ${kind}: ${rpcMessage}` : `hc: ${rpcMessage} (${code})`);
    this.code = code;
    this.rpcMessage = rpcMessage;
    this.kind = kind;
    this.hint = hint;
  }
}

/** The core's answer to the handshake. */
export interface Hello {
  generation: number;
  version: string;
  framed: boolean;
  core: CoreInfo;
  methods: string[] | null;
  features: string[] | null;
  /** The standalone `termcore` daemon; absent from herdr-core and from a core
   * inside a node of an earlier release. */
  termcore?: { pid: number };
}

export const hasFeature = (h: Hello, feature: string): boolean => (h.features ?? []).includes(feature);

/** The kind of core that said hello: the node's own says so among its
 * features (and in its version, internal-<build>); any other is
 * herdr-core. */
export const coreKindOf = (h: Pick<Hello, 'version' | 'features'>): 'internal' | 'herdr-core' =>
  (h.features ?? []).includes('internal') || (h.version ?? '').startsWith('internal-') ? 'internal' : 'herdr-core';

/** Identifies a core: id stays until its state is wiped. */
export interface CoreInfo {
  id: string;
  name: string;
}

/** What a program reported about itself through OSC 7501; the core never
 * infers it from the screen. */
export interface Status {
  state: string;
  kind?: string | null;
  app?: string;
  title?: string;
  msg?: string;
  progress?: number | null;
}

/** The program running in a terminal now. */
export interface Foreground {
  pid: number;
  name: string;
  argv: string[] | null;
  cwd: string;
}

/** The core's record of a terminal, live or finished. Records keep the
 * fields this package does not know, so they can be passed on as sent. */
export interface Terminal {
  address: string;
  name?: string | null;
  state: string;
  argv: string[] | null;
  cwd: string;
  cols: number;
  rows: number;
  created_ms: number;
  /** A new shell took the place of the previous program at this address. */
  restored_shell?: true;
  finished_ms?: number | null;
  pid?: number | null;
  parent?: string | null;
  labels: Record<string, string> | null;
  title?: string;
  keep?: boolean;
  reason?: string | null;
  exit_code?: number | null;
  signal?: number | null;
  status?: Status | null;
  status_ms?: number | null;
  records?: Record<string, Status>;
  reported?: boolean;
  turn?: number;
  foreground?: Foreground | null;
  screen: string;
  [field: string]: unknown;
}

export type { Display };

export interface AttachParams {
  terminal: string;
  cols: number;
  rows: number;
  /** Lines above the screen in the first paint. */
  history?: number;
  /** A viewer that never types or resizes. */
  observe?: boolean;
  /** The terminal's grid as resize messages in the stream (observers). */
  resize_notifications?: boolean;
  /** Continues a stream lost with its connection. */
  resumed?: boolean;
  /** Request a checkpoint or resume a retained emulator at this cursor. */
  sync?: TerminalSync;
  display?: Display;
}

export interface Attached {
  channel: number;
  terminal: Terminal;
  automatic_input?: boolean;
  epoch?: string;
  resize_notifications?: boolean;
}

/** Filters of an event subscription; empty subscribes to everything,
 * documents included. */
export interface SubscribeParams {
  terminal?: string;
  children_of?: string;
  labels?: Record<string, string>;
  docs?: string[];
}

/** The terminals now and the sequence number the events follow. */
export interface Subscribed {
  channel: number | null;
  seq: number;
  terminals: Terminal[] | null;
}

/** One message of an event subscription. */
export interface Notification {
  /** "event", "heartbeat" or "missed". */
  method: string;
  /** Rises by one per event and restarts with the core process. */
  seq: number;
  /** For an event: its type ("created", "status", "doc"…), the terminal it
   * is about (none for documents), the added machine it comes from. */
  type: string;
  terminal: string;
  machine: string;
  data: unknown;
  /** The fresh snapshot of a "missed": events not above its seq are dropped. */
  terminals: Terminal[] | null;
}

/** Why the core closed a stream: for a terminal, how its program ended
 * (reason "exited", "killed", "server_stop"…). */
export interface Exit {
  reason: string;
  exit_code: number | null;
  signal: number | null;
}
