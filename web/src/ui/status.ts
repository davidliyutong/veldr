// What a state means to the user, once for the whole UI: its tone (the
// color it is drawn in) and whether it asks for something. "Offline",
// "stopped" or "not open" are facts the user expected, drawn neutral; only
// what needs the user is a warning, and only what failed an error
// (docs/features/52-ui-components.md).

/** The tones a badge, dot or note is drawn in. */
export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger';

/** A state as the user reads it. */
export type Status =
  /** Doing its work (a host that runs, a machine that is connected). */
  | 'running'
  /** Ready to do it. */
  | 'ready'
  /** Working on something right now. */
  | 'busy'
  /** Not running, as the user left it. */
  | 'stopped'
  /** Not reachable right now (a machine that is off). */
  | 'offline'
  /** Its source is not there right now (an app that is not open); its last
   * values may still be shown. */
  | 'unavailable'
  /** Turned off. */
  | 'off'
  /** Waits for the user (a sign-in, an approval). */
  | 'attention'
  /** Failed. */
  | 'error';

const TONES: Record<Status, Tone> = {
  running: 'success',
  ready: 'success',
  busy: 'accent',
  stopped: 'neutral',
  offline: 'neutral',
  unavailable: 'neutral',
  off: 'neutral',
  attention: 'warning',
  error: 'danger',
};

export function toneOf(s: Status): Tone {
  return TONES[s];
}

/** Whether the state is a problem the user should look at (listed among
 * issues, counted in a summary). */
export function isProblem(s: Status): boolean {
  return s === 'attention' || s === 'error';
}
