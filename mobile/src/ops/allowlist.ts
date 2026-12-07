// Versioned Mobile v1 Operation Set & strict allowlist (PLAN.md §8.4).
//
// Mobile v1 strictly permits ONLY:
//   - The Hub's own name (`hub.info`, read on every connection)
//   - Machine discovery (`machines.list`)
//   - Attention Inbox (`inbox.*`)
//   - Chat read/write, approvals, questions, cancel and the composer's other
//     commands: configuration, the queue, compacting, background tasks; a
//     chat's agent ended, the chat archived or taken back, and a side chat
//     of it opened (`/btw`: the agent's fork of its session, a chat of its
//     own) (`chat.*`; not deleting it, which cannot be undone)
//   - Terminal watch/layout/list/subscribe/focus/input/resize, a terminal
//     view's acknowledgements and automatic answers, and a terminal's
//     program ended (`terminal.kill`, asked first or held) (`terminal.*`;
//     not removing a terminal, labelling it or editing the layout)
//   - The phone's own lock-screen notification target on the Hub, and whether
//     its app is shown, which holds them back (`push.*`)
//   - Coding agents' sessions in terminals: their transcripts read (`agents.tail`,
//     `agents.resolve`), the sessions offered and the user's choice
//     (`agents.candidates`, `agents.choose`), the terminal preview's
//
// Explicitly FORBIDS files, vault, VS Code, GUI windows, port forwarding, and
// generic HTTP forwarding (default-deny allowlist).

export const MOBILE_OP_SET_VERSION = 1;

export type MobileHubOp = 'hub.info';
export type MobileMachineOp = 'machines.list';
export type MobileInboxOp = 'inbox.list' | 'inbox.subscribe' | 'inbox.markSeen';
export type MobileChatOp =
  | 'chat.list'
  | 'chat.read'
  | 'chat.subscribe'
  | 'chat.unsubscribe'
  | 'chat.send'
  | 'chat.approve'
  | 'chat.deny'
  | 'chat.answer'
  | 'chat.cancel'
  | 'chat.configure'
  | 'chat.withdraw'
  | 'chat.steer'
  | 'chat.compact'
  | 'chat.stopTask'
  | 'chat.close'
  | 'chat.archive'
  | 'chat.unarchive'
  | 'chat.side';
export type MobileTerminalOp =
  | 'terminal.watch'
  | 'terminal.unwatch'
  | 'terminal.layout'
  | 'terminal.list'
  | 'terminal.subscribe'
  | 'terminal.unsubscribe'
  | 'terminal.input'
  | 'terminal.answer'
  | 'terminal.ack'
  | 'terminal.resize'
  | 'terminal.focus'
  | 'terminal.kill';

export type MobilePushOp = 'push.setTarget' | 'push.clearTarget' | 'push.presence';

export type MobileAgentsOp = 'agents.tail' | 'agents.resolve' | 'agents.candidates' | 'agents.choose';

export type MobileAllowedOp =
  MobileHubOp | MobileMachineOp | MobileInboxOp | MobileChatOp | MobileTerminalOp | MobilePushOp | MobileAgentsOp;

export type MobileMutatingCategory = 'approval' | 'chat' | 'terminal' | 'session';

export const MOBILE_V1_ALLOWED_OPS: ReadonlySet<string> = new Set<MobileAllowedOp>([
  'hub.info',
  'machines.list',
  'inbox.list',
  'inbox.subscribe',
  'inbox.markSeen',
  'chat.list',
  'chat.read',
  'chat.subscribe',
  'chat.unsubscribe',
  'chat.send',
  'chat.approve',
  'chat.deny',
  'chat.answer',
  'chat.cancel',
  'chat.configure',
  'chat.withdraw',
  'chat.steer',
  'chat.compact',
  'chat.stopTask',
  'chat.close',
  'chat.archive',
  'chat.unarchive',
  'chat.side',
  'terminal.watch',
  'terminal.unwatch',
  'terminal.layout',
  'terminal.list',
  'terminal.subscribe',
  'terminal.unsubscribe',
  'terminal.input',
  'terminal.answer',
  'terminal.ack',
  'terminal.resize',
  'terminal.focus',
  'terminal.kill',
  'push.setTarget',
  'push.clearTarget',
  'push.presence',
  'agents.tail',
  'agents.resolve',
  'agents.candidates',
  'agents.choose',
]);

/** Explicitly named restricted feature domains blocked on mobile v1. */
export const MOBILE_V1_FORBIDDEN_DOMAINS: readonly string[] = [
  'files',
  'file',
  'fs',
  'vault',
  'vscode',
  'code',
  'gui',
  'window',
  'http',
  'forward',
  'forwards',
  'browser',
  'proxy',
] as const;

export class MobileOpForbiddenError extends Error {
  readonly code = 'op_forbidden_on_mobile' as const;
  readonly op: string;
  readonly opSetVersion = MOBILE_OP_SET_VERSION;

  constructor(op: string, reason?: string) {
    super(reason ?? `Operation "${op}" is forbidden in mobile operation set v${MOBILE_OP_SET_VERSION}`);
    this.name = 'MobileOpForbiddenError';
    this.op = op;
  }
}

/** Returns true iff `op` is explicitly permitted in mobile operation set v1. */
export function isAllowedMobileOp(op: string): op is MobileAllowedOp {
  return MOBILE_V1_ALLOWED_OPS.has(op);
}

/**
 * Validates that an operation (or attempted Hub API path) belongs to the
 * versioned mobile v1 allowlist. Throws `MobileOpForbiddenError` for files,
 * vault, VS Code, GUI, generic HTTP forwarding, or any unknown operation.
 */
export function assertAllowedMobileOp(op: string): MobileAllowedOp {
  const normalized = op.trim();
  if (!normalized) {
    throw new MobileOpForbiddenError(op, 'Operation name must be non-empty');
  }

  // Reject any HTTP path forwarding attempt outright (no generic HTTP proxy on mobile v1).
  if (normalized.startsWith('/') || /^https?:\/\//i.test(normalized)) {
    throw new MobileOpForbiddenError(normalized, 'Generic HTTP forwarding is forbidden in mobile v1');
  }

  if (isAllowedMobileOp(normalized)) {
    return normalized;
  }

  const domain = normalized.split('.')[0]?.toLowerCase() ?? '';
  if (MOBILE_V1_FORBIDDEN_DOMAINS.includes(domain)) {
    throw new MobileOpForbiddenError(
      normalized,
      `Domain "${domain}" is explicitly disabled on mobile v${MOBILE_OP_SET_VERSION} (files, vault, VS Code, GUI, and HTTP forwarding are desktop-only)`,
    );
  }

  throw new MobileOpForbiddenError(normalized);
}

/**
 * Classifies non-idempotent user actions whose outcome becomes unknown on disconnect
 * and MUST NEVER be auto-resent on reconnect (PLAN.md §8.4).
 */
export function mutatingCategoryOf(op: MobileAllowedOp): MobileMutatingCategory | null {
  switch (op) {
    case 'chat.approve':
    case 'chat.deny':
    case 'chat.answer':
      return 'approval';
    case 'chat.send':
      return 'chat';
    case 'terminal.input':
      return 'terminal';
    case 'agents.choose':
      return 'session';
    default:
      return null;
  }
}

/** The bounded queues of operations: commands and reads (`control`), what a
 * terminal's view sends while it is shown (`terminal`), and a transcript's
 * pages (`poll`): its long poll waits seconds for what is not written yet,
 * and would hold a command's place that long. */
export type MobileQueueKind = 'control' | 'terminal' | 'poll';

/** Which bounded queue handles this operation. */
export function queueKindOf(op: MobileAllowedOp): MobileQueueKind {
  if (op === 'terminal.input' || op === 'terminal.answer' || op === 'terminal.ack' || op === 'terminal.resize') return 'terminal';
  if (op === 'agents.tail') return 'poll';
  return 'control';
}
