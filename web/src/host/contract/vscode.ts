// Isolated-origin VS Code WebContentsView IPC contract.

import {
  ALL_MODES,
  ALL_WINDOWS,
  booleanSchema,
  CONTRACT_LIMITS,
  CONTROL_CHARS,
  fail,
  hasExactKeys,
  isPlainObject,
  ok,
  PROFILE_ID_RE,
  SAFE_TAB_ID_RE,
  VIEW_ID_RE,
  viewIdSchema,
  viewPlaceSchema,
  viewReparentSchema,
  type EndpointSpec,
  type ReparentTarget,
  type Schema,
  type ViewRect,
} from './schema';

/** Options for opening or registering an isolated-origin VS Code WebContentsView. */
export interface VscodeOpenArgs {
  viewId: string;
  machineId: string;
  folder?: string;
  hubId?: string;
}

/** Placement update for an isolated-origin VS Code WebContentsView (`null` hides it). */
export interface VscodePlaceArgs {
  viewId: string;
  rect: ViewRect | null;
}

/** Request to reparent an isolated-origin VS Code WebContentsView across windows. */
export interface VscodeReparentArgs {
  viewId: string;
  target: ReparentTarget;
}

/** Focus event reported when an isolated-origin VS Code WebContentsView receives keyboard focus. */
export interface VscodeViewFocus {
  viewId: string;
  machineId: string;
}

/** Crash or main-frame load failure reported for an isolated-origin VS Code WebContentsView. */
export interface VscodeViewCrash {
  viewId: string;
  machineId: string;
  reason: string;
  exitCode?: number;
  errorCode?: number;
  description?: string;
}

const VSCODE_OPEN_KEYS: ReadonlySet<string> = new Set(['viewId', 'machineId', 'folder', 'hubId']);

const vscodeOpenSchema: Schema<VscodeOpenArgs> = {
  description: 'open isolated-origin VS Code view options',
  limits: {
    maxViewIdLen: CONTRACT_LIMITS.maxViewIdLen,
    maxMachineIdLen: CONTRACT_LIMITS.maxMachineIdLen,
    maxFolderPathLen: CONTRACT_LIMITS.maxFolderPathLen,
    maxHubIdLen: CONTRACT_LIMITS.maxHubIdLen,
  },
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    for (const k of Object.keys(raw)) {
      if (!VSCODE_OPEN_KEYS.has(k)) return fail('unexpected key');
    }
    if (typeof raw.viewId !== 'string' || !VIEW_ID_RE.test(raw.viewId)) return fail('invalid viewId');
    if (typeof raw.machineId !== 'string' || !SAFE_TAB_ID_RE.test(raw.machineId)) return fail('invalid machineId');
    const out: VscodeOpenArgs = { viewId: raw.viewId, machineId: raw.machineId };
    if (raw.folder !== undefined && raw.folder !== '') {
      if (typeof raw.folder !== 'string' || raw.folder.length > CONTRACT_LIMITS.maxFolderPathLen || CONTROL_CHARS.test(raw.folder)) {
        return fail('invalid folder');
      }
      out.folder = raw.folder;
    }
    if (raw.hubId !== undefined && raw.hubId !== '') {
      if (typeof raw.hubId !== 'string' || !PROFILE_ID_RE.test(raw.hubId)) return fail('invalid hubId');
      out.hubId = raw.hubId;
    }
    return ok(out);
  },
};

const vscodeViewFocusSchema: Schema<VscodeViewFocus> = {
  description: 'isolated-origin VS Code view focus event',
  limits: { maxViewIdLen: CONTRACT_LIMITS.maxViewIdLen, maxMachineIdLen: CONTRACT_LIMITS.maxMachineIdLen },
  decode(raw) {
    if (!hasExactKeys(raw, ['viewId', 'machineId'])) return fail('expected {viewId, machineId}');
    if (typeof raw.viewId !== 'string' || !VIEW_ID_RE.test(raw.viewId)) return fail('invalid viewId');
    if (typeof raw.machineId !== 'string' || !SAFE_TAB_ID_RE.test(raw.machineId)) return fail('invalid machineId');
    return ok({ viewId: raw.viewId, machineId: raw.machineId });
  },
};

const VSCODE_CRASH_KEYS: ReadonlySet<string> = new Set(['viewId', 'machineId', 'reason', 'exitCode', 'errorCode', 'description']);

const vscodeViewCrashSchema: Schema<VscodeViewCrash> = {
  description: 'isolated-origin VS Code view crash or load failure event',
  limits: {
    maxViewIdLen: CONTRACT_LIMITS.maxViewIdLen,
    maxMachineIdLen: CONTRACT_LIMITS.maxMachineIdLen,
    maxDescriptionLen: CONTRACT_LIMITS.maxNavErrorTextLen,
  },
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    for (const k of Object.keys(raw)) {
      if (!VSCODE_CRASH_KEYS.has(k)) return fail('unexpected key');
    }
    if (typeof raw.viewId !== 'string' || !VIEW_ID_RE.test(raw.viewId)) return fail('invalid viewId');
    if (typeof raw.machineId !== 'string' || !SAFE_TAB_ID_RE.test(raw.machineId)) return fail('invalid machineId');
    if (typeof raw.reason !== 'string' || !raw.reason || raw.reason.length > 64 || CONTROL_CHARS.test(raw.reason)) {
      return fail('invalid reason');
    }
    const out: VscodeViewCrash = { viewId: raw.viewId, machineId: raw.machineId, reason: raw.reason };
    if (raw.exitCode !== undefined) {
      if (typeof raw.exitCode !== 'number' || !Number.isInteger(raw.exitCode)) return fail('invalid exitCode');
      out.exitCode = raw.exitCode;
    }
    if (raw.errorCode !== undefined) {
      if (typeof raw.errorCode !== 'number' || !Number.isInteger(raw.errorCode)) return fail('invalid errorCode');
      out.errorCode = raw.errorCode;
    }
    if (raw.description !== undefined) {
      if (typeof raw.description !== 'string' || raw.description.length > CONTRACT_LIMITS.maxNavErrorTextLen) {
        return fail('invalid description');
      }
      if (raw.description) out.description = raw.description;
    }
    return ok(out);
  },
};

export const VSCODE_ENDPOINTS = {
  'vscode.open': {
    name: 'vscode.open',
    channel: 'desktop:vscode-open',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: vscodeOpenSchema,
    result: booleanSchema,
    fallback: false,
  },
  'vscode.place': {
    name: 'vscode.place',
    channel: 'desktop:vscode-place',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: viewPlaceSchema,
  },
  'vscode.destroy': {
    name: 'vscode.destroy',
    channel: 'desktop:vscode-destroy',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: viewIdSchema,
  },
  'vscode.focus': {
    name: 'vscode.focus',
    channel: 'desktop:vscode-focus',
    kind: 'send',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: viewIdSchema,
  },
  'vscode.reparent': {
    name: 'vscode.reparent',
    channel: 'desktop:vscode-reparent',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: viewReparentSchema,
    result: booleanSchema,
    fallback: false,
  },
  'vscode.viewFocus': {
    name: 'vscode.viewFocus',
    channel: 'desktop:vscode-view-focus',
    kind: 'event',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: vscodeViewFocusSchema,
  },
  'vscode.viewCrash': {
    name: 'vscode.viewCrash',
    channel: 'desktop:vscode-view-crash',
    kind: 'event',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: vscodeViewCrashSchema,
  },
} as const satisfies Record<string, EndpointSpec<unknown, unknown>>;
