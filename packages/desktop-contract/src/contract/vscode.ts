import * as z from 'zod/mini';
import {
  type EndpointSpec,
  ALL_MODES,
  ALL_WINDOWS,
  booleanSchema,
  viewIdSchema,
  viewPlaceSchema,
  decodeViewPlace,
  tabIdSchema,
  profileIdSchema,
  integerSchema,
  plainText,
  text,
  CONTRACT_LIMITS,
  emptyAsAbsent,
  omitUndefined,
} from './schema';

const identity = { viewId: viewIdSchema, machineId: tabIdSchema };
const vscodeViewFocusSchema = z.strictObject(identity);
const vscodeOpenSchema = z
  .strictObject({ ...identity, folder: emptyAsAbsent(plainText(CONTRACT_LIMITS.maxFolderPathLen)), hubId: emptyAsAbsent(profileIdSchema) })
  .check(z.overwrite(omitUndefined));
const vscodeViewCrashSchema = z
  .strictObject({
    ...identity,
    reason: plainText(64),
    exitCode: z.optional(integerSchema),
    errorCode: z.optional(integerSchema),
    description: emptyAsAbsent(text(CONTRACT_LIMITS.maxNavErrorTextLen)),
  })
  .check(z.overwrite(omitUndefined));

export type VscodeOpenArgs = z.output<typeof vscodeOpenSchema>;
export type VscodePlaceArgs = z.output<typeof viewPlaceSchema>;
export type VscodeViewFocus = z.output<typeof vscodeViewFocusSchema>;
export type VscodeViewCrash = z.output<typeof vscodeViewCrashSchema>;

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
    decode: decodeViewPlace,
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
