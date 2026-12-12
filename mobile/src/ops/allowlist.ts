// Versioned Mobile v1 Operation Set & strict allowlist (PLAN.md §8.4).
//
// Derived directly from `MOBILE_OP_TABLE` (`./table.ts`) so there is a single
// source of truth for permitted operations, queue routing, and non-idempotent
// reconnect-safety categories. Explicitly FORBIDS files, vault, VS Code, GUI
// windows, port forwarding, and generic HTTP forwarding (default-deny).

import {
  MOBILE_OP_SET_VERSION,
  MOBILE_OP_TABLE,
  type MobileAgentsOp,
  type MobileAllowedOp,
  type MobileChatOp,
  type MobileHubOp,
  type MobileInboxOp,
  type MobileMachineOp,
  type MobileMutatingCategory,
  type MobilePushOp,
  type MobileQueueKind,
  type MobileTerminalOp,
} from './table.ts';

export {
  MOBILE_OP_SET_VERSION,
  type MobileAgentsOp,
  type MobileAllowedOp,
  type MobileChatOp,
  type MobileHubOp,
  type MobileInboxOp,
  type MobileMachineOp,
  type MobileMutatingCategory,
  type MobilePushOp,
  type MobileQueueKind,
  type MobileTerminalOp,
};

export const MOBILE_V1_ALLOWED_OPS: ReadonlySet<string> = new Set<MobileAllowedOp>(Object.keys(MOBILE_OP_TABLE) as MobileAllowedOp[]);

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
  return MOBILE_OP_TABLE[op].mutating ?? null;
}

/** Which bounded queue handles this operation. */
export function queueKindOf(op: MobileAllowedOp): MobileQueueKind {
  return MOBILE_OP_TABLE[op].queue ?? 'control';
}
