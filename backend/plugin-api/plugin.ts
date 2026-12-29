export { defineExtensionPlugin, type ExtensionPlugin } from '../kernel/plugins/extensions/api.ts';
export { service, contribution, defineHubPlugin, type HubPlugin, type PluginContext } from '../kernel/plugins/plugin.ts';
export type { Context, Collection, ServiceRef } from '../kernel/plugins/runtime.ts';
export type { PluginPages } from '../kernel/plugins/pages.ts';
export type { PluginSettings, PluginMachines, PluginPresence } from '../kernel/plugins/context.ts';
export { declareWorkbench } from '../kernel/plugins/packages/entry.ts';
export { declareHub, declareValues } from '../kernel/plugins/declarations.ts';
export {
  BROWSER_CONTROL_CAPABILITY,
  SAVE_PRECONDITIONS_CAPABILITY,
  SAVE_RECREATE_CAPABILITY,
  VAULT_PROOF_CAPABILITY,
} from '../shared/proto/hublink/hello.ts';
