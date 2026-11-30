// Versioned Mobile v1 Operation Set & strict allowlist (PLAN.md §8.4).
//
// Mobile v1 strictly permits ONLY:
//   - Attention Inbox (`inbox.*`)
//   - Chat read/write & approvals (`chat.*`)
//   - Terminal subscribe & input (`terminal.*`)
//
// Explicitly FORBIDS files, vault, VS Code, GUI windows, port forwarding, and
// generic HTTP forwarding (default-deny allowlist).

export const MOBILE_OP_SET_VERSION = 1;

export type MobileInboxOp = 'inbox.list' | 'inbox.subscribe' | 'inbox.markSeen';
export type MobileChatOp = 'chat.list' | 'chat.read' | 'chat.subscribe' | 'chat.send' | 'chat.approve' | 'chat.deny';
export type MobileTerminalOp = 'terminal.list' | 'terminal.subscribe' | 'terminal.unsubscribe' | 'terminal.input' | 'terminal.resize';

export type MobileAllowedOp = MobileInboxOp | MobileChatOp | MobileTerminalOp;

export type MobileMutatingCategory = 'approval' | 'chat' | 'terminal';

export const MOBILE_V1_ALLOWED_OPS: ReadonlySet<string> = new Set<MobileAllowedOp>([
  'inbox.list',
  'inbox.subscribe',
  'inbox.markSeen',
  'chat.list',
  'chat.read',
  'chat.subscribe',
  'chat.send',
  'chat.approve',
  'chat.deny',
  'terminal.list',
  'terminal.subscribe',
  'terminal.unsubscribe',
  'terminal.input',
  'terminal.resize',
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
      return 'approval';
    case 'chat.send':
      return 'chat';
    case 'terminal.input':
      return 'terminal';
    default:
      return null;
  }
}

/** Which bounded queue handles this operation (`control` vs `terminal`). */
export function queueKindOf(op: MobileAllowedOp): 'control' | 'terminal' {
  return op === 'terminal.input' || op === 'terminal.resize' ? 'terminal' : 'control';
}
