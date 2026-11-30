// Step 2 extension-point port interfaces (`profiles` and `forwards`). Both
// report `available: false` in Step 1 so Step 2 (P3 Web Apps / identity pools
// and desktop-hosted port forwarding) can plug into HostPorts and hostCaps()
// without changing callers' wiring.

/** Browser identity pools and desktop Web Apps (Step 2 extension point). */
export interface ProfilesPort {
  /** True when the host manages isolated browser identity partitions and Web Apps. */
  readonly available: boolean;
}

/** Host-managed local loopback port forwarding (Step 2 / Step 3 extension point). */
export interface ForwardsPort {
  /** True when the host manages loopback port-forward listeners natively. */
  readonly available: boolean;
}
