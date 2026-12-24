// Authoritative TypeScript contract for the core Rust N-API addon
// (`native/rust/crates/native-addon/src/lib.rs`, built into `dist/native/native-<platform>.node`).
// Pure TypeScript types and runtime type guards: safe for Bun, Node, and Electron Main.

/** Current native addon ABI version verified at load time. */
export const NATIVE_ABI_VERSION = 1;

/** Exports of the core native N-API addon. */
export interface NativeAddon {
  /** Minimal liveness probe for cross-runtime addon verification; returns `"pong"`. */
  ping(): string;
  /** Numeric ABI version implemented by this native addon binary. */
  abiVersion(): number;
}

/** Runtime shape check applied immediately after `process.dlopen`. */
export function isNativeAddon(value: unknown): value is NativeAddon {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.ping === 'function' && typeof candidate.abiVersion === 'function';
}
