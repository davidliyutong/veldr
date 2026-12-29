/** The states of an agent, as rules and the terminal core report them. */
export const State = {
  Idle: 'idle',
  Working: 'working',
  Blocked: 'blocked',
  Unknown: 'unknown',
  /** Reported once when working or blocked became idle (a turn that
   * ended); no rule's state. */
  Done: 'done',
} as const;

export type AgentStatus = (typeof State)[keyof typeof State];

/** The hub and node observe the same program independently. An idle prompt
 * after work is a completed turn until the hub marks it seen. */
export function nextAgentStatus(previous: string | undefined, state: string): AgentStatus {
  switch (state) {
    case State.Idle:
      return previous === State.Working || previous === State.Blocked || previous === State.Done ? State.Done : State.Idle;
    case 'error':
      return State.Blocked;
    case State.Working:
    case State.Blocked:
    case State.Done:
      return state;
    default:
      return State.Unknown;
  }
}
