import { z } from 'zod';
import { OPERATIONS } from './operations.ts';

export const pluginId = z
  .string()
  .max(64)
  .regex(/^[a-z][a-z0-9]*$/)
  .refine((id) => !Object.hasOwn(Object.prototype, id) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(id));
const ids = z.array(pluginId).refine((values) => new Set(values).size === values.length);
export const hubManifest = z
  .strictObject({
    owner: z.literal('ui').optional(),
    host: z.literal('extension').optional(),
    requires: ids.optional(),
    uses: ids.optional(),
    uiCapabilities: z.record(z.string().regex(/^[a-z][a-z0-9]*$/), z.string().min(1)).optional(),
    provides: z.array(z.string().regex(/^[a-z][a-zA-Z0-9]*$/)).optional(),
    reload: z.boolean().optional(),
    toggle: z.union([z.literal(false), z.string().min(1)]).optional(),
    defaultOff: z.boolean().optional(),
    stateWorker: z.literal(true).optional(),
    machineState: z.literal(true).optional(),
  })
  .refine((h) => !(h.toggle === false && h.defaultOff !== undefined), 'always-on plugin cannot declare defaultOff');

export const NATIVE_TARGETS = ['hub', 'machine'] as const;
export type NativeTarget = (typeof NATIVE_TARGETS)[number];
export const nativeManifest = z.strictObject({
  rust: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/),
  targets: z
    .array(z.enum(NATIVE_TARGETS))
    .min(1)
    .refine((values) => new Set(values).size === values.length, 'duplicate native target'),
});
export type NativeManifest = z.output<typeof nativeManifest>;

// Both the repository build and the standalone packer extend this contract.
// UI and machine bootstrapping differ between source trees and compiled ESM.
export const pluginManifest = z.strictObject({
  id: pluginId,
  order: z.int().nonnegative(),
  hub: hubManifest.optional(),
  operation: z.enum(OPERATIONS).optional(),
  extension: z.literal(true).optional(),
  native: nativeManifest.optional(),
});

type Hub = z.output<typeof hubManifest>;
export type HubManifest = { readonly [K in keyof Hub]: Readonly<Hub[K]> };

/** Where a binding applies: in the main window outside dialogs (terminal;
 * in a VS Code pane too, for the keys VS Code leaves), there except while a
 * terminal has the keyboard (editor: editors, VS Code panes, pane headers
 * and the application's own controls; the key goes to the terminal's
 * program), only while a VS Code pane has the keyboard (vscode), while a
 * dialog of the application is open (dialog), or everywhere (always). */
export const WHENS = ['terminal', 'editor', 'vscode', 'dialog', 'always'] as const;

/** Platforms the default bindings differ by: the desktop app on macOS,
 * Windows and Linux. */
export const PLATFORMS = ['mac', 'windows', 'linux'] as const;
