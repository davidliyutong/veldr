import type { ComponentType } from 'react';

/** Declarative triggers that lazily activate a plugin on demand. */
export type ActivationEvent = 'onStartupFinished' | `onView:${string}` | `onPane:${string}` | `onService:${string}`;

export interface PluginManifest {
  readonly id: string;
  readonly activationEvents: readonly ActivationEvent[];
}

export interface PluginManifestInput {
  id: string;
  activationEvents?: readonly ActivationEvent[];
}

export function createPluginManifest(input: PluginManifestInput): PluginManifest {
  return Object.freeze({
    id: input.id,
    activationEvents: Object.freeze([...(input.activationEvents ?? [])]),
  });
}

/** A first-class background overlay or modal portal contributed by a plugin,
 * mounted independently of the status bar. */
export interface OverlayDef {
  /** Unique overlay id (e.g. "<plugin>" or "<plugin>.<name>"). */
  id: string;
  component: ComponentType;
}
