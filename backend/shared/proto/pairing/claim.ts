// @state pairing-claim | One code and device connection attempt | Pending reply, approval or cancellation | Resume the accepted claim before its deadline | Stop retrying on expiry or abort | Hub pairing stream
import { sleep } from '../../lib/wait';
import {
  PairReplyStatus,
  PairStreamError,
  PairStreamErrorCode,
  submitPairCode,
  type PairRequestMessage,
  type PairReplyApproved,
  type PairReplyPending,
} from './request';

const MAX_DECIDE_MS = 15 * 60_000;
const SUBMIT_GRACE_MS = 60_000;
export const RECONNECT_MAX_DELAY_MS = 8_000;
type Resume = { until: number; delay: number };
type Waiting = Resume & { kind: 'waiting'; hubId: string };
type Attempt = { kind: 'initial' } | Waiting | (Resume & { kind: 'confirming'; deviceId: string });

// A failed first dial has no claim to resume. A phone also reconnects
// after approval to verify a normal session before storing the device.
export class PairingClaim {
  private state: Attempt = { kind: 'initial' };
  private readonly now: () => number;
  private readonly signal?: AbortSignal;
  private readonly minimum: number;
  private readonly maximum: number;

  constructor(now: () => number, signal?: AbortSignal, minimum = 1000, maximum = RECONNECT_MAX_DELAY_MS) {
    this.now = now;
    this.signal = signal;
    this.minimum = Math.min(minimum, maximum);
    this.maximum = maximum;
  }

  get waiting() {
    return this.state.kind === 'waiting' ? this.state : undefined;
  }

  get confirming() {
    return this.state.kind === 'confirming' ? this.state : undefined;
  }

  confirm(reply: PairReplyApproved, ms: number) {
    this.state = { kind: 'confirming', deviceId: reply.device.id, until: this.now() + ms, delay: this.minimum };
  }

  async submit(
    mux: Parameters<typeof submitPairCode>[0],
    request: PairRequestMessage & { code: string },
    onPending: (reply: PairReplyPending, deadline: number) => void,
    timeoutMs?: number,
  ) {
    const previous = this.waiting;
    const reply = await submitPairCode(mux, request, {
      signal: this.signal,
      timeoutMs: previous ? Math.min(timeoutMs ?? Infinity, Math.max(1000, previous.until - this.now() + SUBMIT_GRACE_MS)) : timeoutMs,
      onPending: (reply) => {
        // Replaying a pending message must not extend the original wait.
        const until = Math.round(Math.min(reply.request.decideBy, this.waiting?.until ?? this.now() + MAX_DECIDE_MS));
        this.state = { kind: 'waiting', hubId: this.waiting?.hubId ?? reply.hubId, until, delay: this.minimum };
        onPending(reply, until);
      },
    });
    if (reply.ok && reply.status === PairReplyStatus.Pending)
      throw new PairStreamError(PairStreamErrorCode.NoReply, 'pairing ended before the decision');
    return reply;
  }

  async retry() {
    const state = this.state;
    if (state.kind === 'initial') return false;
    const remaining = state.until - this.now();
    if (remaining <= 0 || !(await sleep(Math.min(state.delay, remaining), this.signal))) return false;
    if (this.signal?.aborted || this.now() >= state.until || this.state !== state) return false;
    this.state = { ...state, delay: Math.min(state.delay * 2, this.maximum) };
    return true;
  }
}
