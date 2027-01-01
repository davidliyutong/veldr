// One optional delegation to the parent on the launch pipes.
// Never inherit this capability in a second launch or a replacement window.
import { waitForResult } from '../../../backend/shared/lib/wait';
import { fstatSync } from 'node:fs';
import type { Readable, Writable } from 'node:stream';
import {
  inspectionPipeRequest,
  inspectionResponse,
  inspectionOutput,
  desktopLayoutOperations,
  captureLineLimit,
  inspectionPhaseMs,
  type CapturePlan,
  type InspectionAllowResult,
  type InspectionOutput,
  inspectionRequest,
  inspectionEvents,
  layoutMcp,
  type InspectionJob,
  type InspectionResult,
  type InspectionReply,
} from '@workspace/desktop-contract';

const unavailable = { ok: false, error: 'unavailable' } as const;
type Audit = (event: string) => void;

export interface InspectionBinding {
  readonly kind: 'local' | 'paired';
  readonly current: () => boolean;
  readonly capture?: (plan: CapturePlan) => Promise<string | undefined>;
}

/** Immutable identity for one confirmation/sharing round so stale async
 * callbacks, timeouts, or renderer IPC messages can never affect a later grant. */
export interface ActiveGrant {
  readonly id: symbol;
  readonly token: number;
  readonly binding: InspectionBinding;
  readonly abort: AbortController;
}

type Poll = (job: InspectionJob | null) => void;

export type InspectionChannel =
  | { readonly kind: 'idle' }
  | { readonly kind: 'waiting' | 'reserved'; readonly deliver: Poll }
  | { readonly kind: 'running'; readonly job: InspectionJob; readonly finish: (value: InspectionResult) => void };

export type SharingState =
  | { readonly kind: 'unshared'; readonly closed: false; readonly binding?: InspectionBinding }
  | { readonly kind: 'unshared'; readonly closed: true }
  | { readonly kind: 'confirming'; readonly grant: ActiveGrant }
  | { readonly kind: 'sharing'; readonly grant: ActiveGrant; readonly channel: InspectionChannel };

// Centralized sharing state transitions: illegal combinations (channel while
// unshared/confirming, binding while closed, confirming without an offer)
// cannot be constructed.
export function createSharingState(): SharingState {
  return { kind: 'unshared', closed: false };
}

export function offerSharing(state: SharingState, binding: InspectionBinding): SharingState {
  if (state.kind !== 'unshared' || state.closed || !binding.current()) return state;
  return { kind: 'unshared', closed: false, binding };
}

export function clearOffer(state: SharingState, binding: InspectionBinding): SharingState {
  if (state.kind !== 'unshared' || state.closed || state.binding !== binding) return state;
  return { kind: 'unshared', closed: false };
}

export function beginConfirmation(state: SharingState, token: number): Extract<SharingState, { kind: 'confirming' }> | undefined {
  if (state.kind !== 'unshared' || state.closed || !state.binding || !state.binding.current()) return undefined;
  return {
    kind: 'confirming',
    grant: { id: Symbol('inspection-grant'), token, binding: state.binding, abort: new AbortController() },
  };
}

export function approveSharing(state: SharingState, grantId: symbol): Extract<SharingState, { kind: 'sharing' }> | undefined {
  if (state.kind !== 'confirming' || state.grant.id !== grantId || state.grant.abort.signal.aborted || !state.grant.binding.current()) {
    return undefined;
  }
  return { kind: 'sharing', grant: state.grant, channel: { kind: 'idle' } };
}

export function updateChannel(
  state: SharingState,
  grantId: symbol,
  channel: InspectionChannel,
): Extract<SharingState, { kind: 'sharing' }> | undefined {
  if (state.kind !== 'sharing' || state.grant.id !== grantId) return undefined;
  return { ...state, channel };
}

export function revokeSharing(
  state: SharingState,
  grantId?: symbol,
): {
  next: SharingState;
  changed: boolean;
  grant?: ActiveGrant;
  channel?: InspectionChannel;
} {
  if (state.kind !== 'confirming' && state.kind !== 'sharing') return { next: state, changed: false };
  if (grantId !== undefined && state.grant.id !== grantId) return { next: state, changed: false };
  const binding = state.grant.binding.current() ? state.grant.binding : undefined;
  return {
    next: binding ? { kind: 'unshared', closed: false, binding } : { kind: 'unshared', closed: false },
    changed: true,
    grant: state.grant,
    channel: state.kind === 'sharing' ? state.channel : undefined,
  };
}

export function stopSharing(state: SharingState): {
  next: Extract<SharingState, { kind: 'unshared'; closed: true }>;
  changed: boolean;
  grant?: ActiveGrant;
  channel?: InspectionChannel;
} {
  if (state.kind === 'unshared' && state.closed) return { next: state, changed: false };
  return {
    next: { kind: 'unshared', closed: true },
    changed: true,
    grant: state.kind === 'confirming' || state.kind === 'sharing' ? state.grant : undefined,
    channel: state.kind === 'sharing' ? state.channel : undefined,
  };
}

// A native prompt or compositor call may outlive a window. Stop waiting
// when the grant or delegation ends, even if the underlying promise never settles.
async function during<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T | undefined> {
  if (signal.aborted) return;
  try {
    const value = await waitForResult(run(), signal);
    if (!signal.aborted) return value;
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}

export class LayoutDelegation {
  private state: SharingState = createSharingState();
  private readonly cancelled = new AbortController();
  private readonly counts = new Map<string, number>();
  private serial = 0;
  private grantSerial = 0;

  constructor(private readonly audit: Audit) {}

  private note(event: string): void {
    this.counts.set(event, (this.counts.get(event) ?? 0) + 1);
  }

  private teardownChannel(channel?: InspectionChannel): void {
    if (!channel) return;
    if (channel.kind === 'running') channel.finish(unavailable);
    else if ('deliver' in channel) channel.deliver(null);
  }

  private flushSummary(): void {
    if (this.counts.size === 0) return;
    const summary = [...this.counts.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, n]) => `${k}=${n}`)
      .join(' ');
    this.counts.clear();
    this.audit(`summary ${summary}`);
  }

  get signal() {
    return this.cancelled.signal;
  }

  /** True once the user has started confirming or actively sharing a window. */
  get bound() {
    return this.state.kind === 'confirming' || this.state.kind === 'sharing';
  }

  get phase(): SharingState['kind'] {
    return this.state.kind;
  }

  get closed(): boolean {
    return this.state.kind === 'unshared' && this.state.closed;
  }

  offer(binding: InspectionBinding): boolean {
    const next = offerSharing(this.state, binding);
    if (next === this.state) return false;
    this.state = next;
    return true;
  }

  unoffer(binding: InspectionBinding): void {
    this.state = clearOffer(this.state, binding);
  }

  async allow(confirm: (signal: AbortSignal) => Promise<boolean>): Promise<InspectionAllowResult> {
    const confirming = beginConfirmation(this.state, ++this.grantSerial);
    if (!confirming) return { ok: false };
    const { grant } = confirming;
    this.state = confirming;
    try {
      const ok = await during(grant.abort.signal, () => confirm(grant.abort.signal));
      if (ok) {
        const shared = approveSharing(this.state, grant.id);
        if (shared) {
          this.state = shared;
          this.audit('allowed');
          return { ok: true, grant: grant.token };
        }
      } else if (
        ok === false &&
        this.state.kind === 'confirming' &&
        this.state.grant.id === grant.id &&
        !grant.abort.signal.aborted &&
        grant.binding.current()
      ) {
        // Explicit user refusal ends the launch-pipe offer permanently.
        this.stop();
        return { ok: false };
      }
    } catch {
      /* A closed dialog cannot grant access. */
    }
    this.revoke(grant.id);
    return { ok: false };
  }

  private live(grantId: symbol): Extract<SharingState, { kind: 'sharing' }> | undefined {
    const state = this.state;
    if (state.kind !== 'sharing' || state.grant.id !== grantId) return undefined;
    if (state.grant.abort.signal.aborted || !state.grant.binding.current() || this.state !== state) return undefined;
    return state;
  }

  private setChannel(grantId: symbol, channel: InspectionChannel): void {
    const next = updateChannel(this.state, grantId, channel);
    if (next) this.state = next;
  }

  // A renderer waits for one operation at a time. It returns the previous
  // response when it asks for the next. No backlog survives a revocation or stop.
  next(grantToken: number, reply: InspectionReply | null): Promise<InspectionJob | null> {
    const current = this.state;
    if (current.kind !== 'sharing' || current.grant.token !== grantToken) return Promise.resolve(null);
    const grantId = current.grant.id;
    const state = this.live(grantId);
    if (!state) {
      this.revoke(grantId);
      return Promise.resolve(null);
    }
    const pending = state.channel;
    if (pending.kind === 'waiting' || pending.kind === 'reserved') return Promise.resolve(null);
    if (reply === null) {
      if (pending.kind !== 'idle') return Promise.resolve(null);
      return new Promise((deliver) => {
        this.setChannel(grantId, { kind: 'waiting', deliver });
      });
    }
    if (pending.kind !== 'running' || pending.job.id !== reply.id) {
      this.revoke(grantId);
      return Promise.resolve(null);
    }
    const { request } = pending.job;
    const result = reply.result;
    const pluginMatches =
      request.op !== 'plugins.apply' ||
      !result.ok ||
      ('pluginSwitch' in result &&
        result.pluginSwitch.id === request.plugin.id &&
        result.pluginSwitch.enabled === request.plugin.enabled &&
        result.pluginSwitch.scope === request.plugin.scope);
    if (!inspectionResponse(request, result) || !pluginMatches) {
      this.revoke(grantId);
      return Promise.resolve(null);
    }
    // Hold the poll through delivery and the second observation of a capture.
    return new Promise((deliver) => {
      this.setChannel(grantId, { kind: 'reserved', deliver });
      pending.finish(result);
    });
  }

  request = async (raw: unknown): Promise<InspectionOutput> => {
    if (this.state.kind === 'unshared' && this.state.closed) return unavailable;
    if (!inspectionRequest(raw)) return { ok: false, error: 'invalid_request' };
    if (this.state.kind !== 'sharing') {
      this.note('denied');
      return { ok: false, error: 'forbidden' };
    }
    const grant = this.state.grant;
    const initial = this.live(grant.id);
    if (!initial) {
      this.revoke(grant.id);
      return unavailable;
    }
    if (raw.op === 'window.capture' && !initial.grant.binding.capture) {
      this.note(inspectionEvents(raw.op).denied);
      return { ok: false, error: 'forbidden' };
    }
    if (initial.channel.kind !== 'waiting') return unavailable;
    this.setChannel(grant.id, { kind: 'reserved', deliver: initial.channel.deliver });
    const ask = () => {
      const cur = this.live(grant.id);
      if (!cur || cur.channel.kind !== 'reserved') return Promise.resolve<InspectionResult>(unavailable);
      const { deliver } = cur.channel;
      const job = { request: raw, id: ++this.serial };
      return new Promise<InspectionResult>((finish) => {
        this.setChannel(grant.id, { kind: 'running', job, finish });
        deliver(job);
      });
    };
    const timeout = setTimeout(() => this.revoke(grant.id), inspectionPhaseMs);
    timeout.unref();
    try {
      const result = await ask();
      const cur = this.live(grant.id);
      if (!cur) {
        this.revoke(grant.id);
        return unavailable;
      }
      if (result.ok && 'capabilities' in result) {
        // The renderer cannot see compositor ownership. Report the intersection.
        const offered = result.capabilities;
        this.note(inspectionEvents('window.capabilities').success);
        return {
          ok: true,
          target: result.target,
          capabilities: {
            'layout.read': true,
            'performance.sample': offered['performance.sample'],
            'window.capture': offered['window.capture'] && !!cur.grant.binding.capture,
            'sidebar.show': offered['sidebar.show'] === true,
            'panes.activity': offered['panes.activity'] === true,
            'plugins.list': offered['plugins.list'] === true,
            'plugins.apply': offered['plugins.apply'] === true,
          },
        };
      }
      if (result.ok && 'capturePlan' in result) {
        const capture = cur.grant.binding.capture;
        if (!capture) return unavailable;
        try {
          const data = await during(grant.abort.signal, () => capture(result.capturePlan));
          if (!data || !this.live(grant.id)) {
            if (!this.live(grant.id)) this.revoke(grant.id);
            return unavailable;
          }
          const after = await ask();
          if (!this.live(grant.id)) {
            this.revoke(grant.id);
            return unavailable;
          }
          if (!after.ok || !('capturePlan' in after) || JSON.stringify(after.capturePlan) !== JSON.stringify(result.capturePlan))
            return { ok: false, error: 'stale_target' };
          const output = { ok: true, target: result.target, image: { mimeType: 'image/png', data } } as const;
          if (!inspectionOutput(raw, output)) return unavailable;
          this.note(inspectionEvents('window.capture').success);
          return output;
        } catch {
          return unavailable;
        }
      }
      this.note(inspectionEvents(raw.op)[result.ok ? 'success' : 'denied']);
      return result;
    } finally {
      clearTimeout(timeout);
      if (this.state.kind === 'sharing' && this.state.grant.id === grant.id && this.state.channel.kind === 'reserved') {
        this.setChannel(grant.id, { kind: 'waiting', deliver: this.state.channel.deliver });
      }
    }
  };

  /** Revokes the current confirmation or sharing round while keeping the
   * channel open for re-authorization when the binding still holds or is re-offered. */
  revoke = (grantId?: symbol): boolean => {
    const { next, changed, grant, channel } = revokeSharing(this.state, grantId);
    if (!changed) return false;
    this.state = next;
    grant?.abort.abort();
    this.teardownChannel(channel);
    this.flushSummary();
    this.audit('revoked');
    return true;
  };

  /** IPC-facing revoke keyed by the numeric grant token; ignores stale tokens. */
  revokeToken(token?: number): boolean {
    if (token === undefined) return this.revoke();
    const state = this.state;
    if ((state.kind !== 'confirming' && state.kind !== 'sharing') || state.grant.token !== token) return false;
    return this.revoke(state.grant.id);
  }

  stop = () => {
    const { next, changed, grant, channel } = stopSharing(this.state);
    if (!changed) return;
    this.state = next;
    grant?.abort.abort();
    this.cancelled.abort();
    this.teardownChannel(channel);
    this.flushSummary();
    this.audit('closed');
  };
}

// One JSON object per line. Pause input while waiting for either process.
// Sharing lasts until the user stops sharing or either pipe closes.
export function serveLayout(input: Readable, output: Writable, mode: 'stdio' | 'mcp', audit: Audit) {
  const session = new LayoutDelegation(audit);
  const dispatch = mode === 'mcp' ? layoutMcp(session.request, desktopLayoutOperations) : session.request;
  let tail = Buffer.alloc(0);
  let ended = false;
  const close = () => {
    if (ended) return;
    ended = true;
    session.stop();
    input.off('data', receive);
    input.pause();
    input.off('end', close);
    input.off('close', close);
    output.off('close', close);
    tail = Buffer.alloc(0);
  };
  const receive = (bytes: Buffer) => {
    input.pause();
    void processChunk(bytes).then(() => {
      if (!ended) input.resume();
    }, close);
  };
  const processChunk = async (bytes: Buffer) => {
    if (bytes.length > 65536) return close();
    const data = Buffer.concat([tail, bytes]);
    let start = 0;
    while (!ended) {
      const end = data.indexOf(10, start);
      if ((end < 0 ? data.length : end) - start > 4096) return close();
      if (end < 0) {
        tail = Buffer.from(data.subarray(start));
        return;
      }
      const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(start, end)));
      start = end + 1;
      const envelope = mode === 'stdio' ? inspectionPipeRequest.safeParse(raw).data : undefined;
      const result = await dispatch(envelope?.request ?? raw);
      if (ended || result === undefined) continue;
      const line = JSON.stringify(envelope ? { id: envelope.id, result } : result) + '\n';
      if (Buffer.byteLength(line) > captureLineLimit) return close();
      await new Promise<void>((resolve, reject) => output.write(line, (e) => (e ? reject(e) : resolve())));
    }
  };
  input.on('error', close).once('end', close).once('close', close);
  output.on('error', close).once('close', close);
  input.on('data', receive);
  return { session, close };
}

export function launchLayout(args: readonly string[], audit: Audit) {
  const flags = args.filter((a) => a === '--layout-stdio' || a === '--layout-mcp');
  if (flags.length !== 1) return;
  try {
    for (const fd of [0, 1]) {
      const stat = fstatSync(fd);
      if (!stat.isFIFO() && !stat.isSocket()) return;
    }
    return serveLayout(process.stdin, process.stdout, flags[0] === '--layout-mcp' ? 'mcp' : 'stdio', audit);
  } catch {
    audit('unavailable');
    return;
  }
}
