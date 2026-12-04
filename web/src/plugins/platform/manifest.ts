// Serializable declarative plugin manifest, activation event, capability,
// trust-tier, and overlay definitions. Designed so Tier-1 compiled trusted
// plugins and a future Tier-2 sandboxed plugin host (Web Worker / opaque-origin
// iframe) share the exact same manifest and contribution vocabulary.
import type { ComponentType } from 'react';

/** Declarative triggers that lazily activate a plugin on demand. */
export type ActivationEvent =
  | 'onStartupFinished'
  | `onCommand:${string}`
  | `onView:${string}`
  | `onPane:${string}`
  | `onFileOpen:${string}`
  | `onHubMessage:${string}`
  | `onService:${string}`;

/** Fine-grained capabilities a plugin may declare and exercise through its
 * PluginContext. */
export type PluginCapability =
  | 'commands'
  | 'views'
  | 'panes'
  | 'menus'
  | 'statusBar'
  | 'overlays'
  | 'messages'
  | 'storage'
  | 'services:provide'
  | 'services:consume'
  | 'notifications';

/** Trust model for a plugin host: Tier-1 compiled-in trusted plugins vs.
 * Tier-2 isolated worker/iframe plugins. */
export type PluginTrustTier = 'trusted' | 'sandboxed';

/** All capabilities granted by default to legacy Tier-1 trusted plugins that
 * do not explicitly enumerate a narrower capability set. */
export const ALL_PLUGIN_CAPABILITIES: readonly PluginCapability[] = Object.freeze([
  'commands',
  'views',
  'panes',
  'menus',
  'statusBar',
  'overlays',
  'messages',
  'storage',
  'services:provide',
  'services:consume',
  'notifications',
]);

/** Serializable metadata describing a plugin's trust boundary, lazy activation
 * triggers, and declared capabilities. */
export interface PluginManifest {
  readonly id: string;
  readonly trustTier: PluginTrustTier;
  readonly activationEvents: readonly ActivationEvent[];
  readonly capabilities: readonly PluginCapability[];
}

export interface PluginManifestInput {
  id: string;
  trustTier?: PluginTrustTier;
  activationEvents?: readonly ActivationEvent[];
  capabilities?: readonly PluginCapability[];
}

/** Builds a frozen, serializable PluginManifest. Untrusted ('sandboxed')
 * plugins fail closed to zero capabilities unless explicitly declared; trusted
 * plugins default to ALL_PLUGIN_CAPABILITIES when capabilities are omitted for
 * backward compatibility. */
export function createPluginManifest(input: PluginManifestInput): PluginManifest {
  const trustTier: PluginTrustTier = input.trustTier ?? 'trusted';
  const activationEvents = Object.freeze([...(input.activationEvents ?? [])]);
  const capabilities =
    input.capabilities !== undefined
      ? Object.freeze([...input.capabilities])
      : trustTier === 'trusted'
        ? ALL_PLUGIN_CAPABILITIES
        : Object.freeze([]);
  return Object.freeze({
    id: input.id,
    trustTier,
    activationEvents,
    capabilities,
  });
}

/** Checks whether a plugin manifest grants capability `cap`. */
export function hasCapability(manifest: PluginManifest, cap: PluginCapability): boolean {
  return manifest.capabilities.includes(cap);
}

/** A first-class background overlay or modal portal contributed by a plugin,
 * replacing invisible statusItems portal components and hasBackgroundStatus. */
export interface OverlayDef {
  /** Unique overlay id (e.g. "<plugin>" or "<plugin>.<name>"). */
  id: string;
  component: ComponentType;
}
