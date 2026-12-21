/** Translucent window backdrop materials supported by the host OS. */
export interface MaterialPort {
  /** True when the host can draw at least one non-opaque window material. */
  readonly available: boolean;
  /** Material ids from spec/tokens.json the host can draw on this system. */
  readonly materials: readonly string[];
}
