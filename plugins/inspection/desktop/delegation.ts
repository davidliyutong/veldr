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

type Poll = (job: InspectionJob | null) => void;

export type InspectionChannel =
  | { readonly kind: 'idle' }
  | { readonly kind: 'waiting' | 'reserved'; readonly deliver: Poll }
  | { readonly kind: 'running'; readonly job: InspectionJob; readonly finish: (value: InspectionResult) => void };

export type SharingState =
  | { readonly kind: 'unshared'; readonly closed: false; readonly binding?: InspectionBinding }
  | { readonly kind: 'unshared'; readonly closed: true }
  | { readonly kind: 'confirming'; readonly binding: InspectionBinding }
  | { readonly kind: 'sharing'; readonly binding: InspectionBinding; readonly channel: InspectionChannel };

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

export function beginConfirmation(state: SharingState): Extract<SharingState, { kind: 'confirming' }> | undefined {
  if (state.kind !== 'unshared' || state.closed || !state.binding || !state.binding.current()) return undefined;
  return { kind: 'confirming', binding: state.binding };
}

export function approveSharing(state: SharingState): Extract<SharingState, { kind: 'sharing' }> | undefined {
  if (state.kind !== 'confirming' || !state.binding.current()) return undefined;
  return { kind: 'sharing', binding: state.binding, channel: { kind: 'idle' } };
}

export function updateChannel(state: SharingState, channel: InspectionChannel): Extract<SharingState, { kind: 'sharing' }> | undefined {
  if (state.kind !== 'sharing') return undefined;
  return { ...state, channel };
}

export function stopSharing(state: SharingState): {
  next: Extract<SharingState, { kind: 'unshared'; closed: true }>;
  changed: boolean;
  channel?: InspectionChannel;
} {
  if (state.kind === 'unshared' && state.closed) return { next: state, changed: false };
  return {
    next: { kind: 'unshared', closed: true },
    changed: true,
    channel: state.kind === 'sharing' ? state.channel : undefined,
  };
}

// A native prompt or compositor call may outlive a window. Stop waiting
// when the delegation ends, even if the underlying promise never settles.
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

  constructor(private readonly audit: Audit) {}

  private note(event: string): void {
    this.counts.set(event, (this.counts.get(event) ?? 0) + 1);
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

  offer(binding: InspectionBinding): boolean {
    const next = offerSharing(this.state, binding);
    if (next === this.state) return false;
    this.state = next;
    return true;
  }

  unoffer(binding: InspectionBinding): void {
    this.state = clearOffer(this.state, binding);
  }

  async allow(confirm: () => Promise<boolean>): Promise<boolean> {
    const confirming = beginConfirmation(this.state);
    if (!confirming) return false;
    this.state = confirming;
    try {
      const ok = await during(this.signal, confirm);
      if (ok) {
        const shared = approveSharing(this.state);
        if (shared) {
          this.state = shared;
          this.audit('allowed');
          return true;
        }
      }
    } catch {
      /* A closed dialog cannot grant access. */
    }
    this.stop();
    return false;
  }

  private live(): Extract<SharingState, { kind: 'sharing' }> | undefined {
    const state = this.state;
    if (state.kind !== 'sharing') return undefined;
    if (!state.binding.current() || this.state !== state) return undefined;
    return state;
  }

  private setChannel(channel: InspectionChannel): void {
    const next = updateChannel(this.state, channel);
    if (next) this.state = next;
  }

  // A renderer waits for one operation at a time. It returns the previous
  // response when it asks for the next. No backlog survives a cancellation.
  next(reply: InspectionReply | null): Promise<InspectionJob | null> {
    if (this.state.kind !== 'sharing') return Promise.resolve(null);
    const state = this.live();
    if (!state) {
      this.stop();
      return Promise.resolve(null);
    }
    const pending = state.channel;
    if (pending.kind === 'waiting' || pending.kind === 'reserved') return Promise.resolve(null);
    if (reply === null) {
      if (pending.kind !== 'idle') return Promise.resolve(null);
      return new Promise((deliver) => {
        this.setChannel({ kind: 'waiting', deliver });
      });
    }
    if (pending.kind !== 'running' || pending.job.id !== reply.id) {
      this.stop();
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
      this.stop();
      return Promise.resolve(null);
    }
    // Hold the poll through delivery and the second observation of a capture.
    return new Promise((deliver) => {
      this.setChannel({ kind: 'reserved', deliver });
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
    const initial = this.live();
    if (!initial) {
      this.stop();
      return unavailable;
    }
    if (raw.op === 'window.capture' && !initial.binding.capture) {
      this.note(inspectionEvents(raw.op).denied);
      return { ok: false, error: 'forbidden' };
    }
    if (initial.channel.kind !== 'waiting') return unavailable;
    this.setChannel({ kind: 'reserved', deliver: initial.channel.deliver });
    const ask = () => {
      const cur = this.live();
      if (!cur || cur.channel.kind !== 'reserved') return Promise.resolve<InspectionResult>(unavailable);
      const { deliver } = cur.channel;
      const job = { request: raw, id: ++this.serial };
      return new Promise<InspectionResult>((finish) => {
        this.setChannel({ kind: 'running', job, finish });
        deliver(job);
      });
    };
    const timeout = setTimeout(this.stop, inspectionPhaseMs);
    timeout.unref();
    try {
      const result = await ask();
      const cur = this.live();
      if (!cur) {
        this.stop();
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
            'window.capture': offered['window.capture'] && !!cur.binding.capture,
            'sidebar.show': offered['sidebar.show'] === true,
            'panes.activity': offered['panes.activity'] === true,
            'plugins.list': offered['plugins.list'] === true,
            'plugins.apply': offered['plugins.apply'] === true,
          },
        };
      }
      if (result.ok && 'capturePlan' in result) {
        const capture = cur.binding.capture;
        if (!capture) return unavailable;
        try {
          const data = await during(this.signal, () => capture(result.capturePlan));
          if (!data || !this.live()) return unavailable;
          const after = await ask();
          if (!this.live()) {
            this.stop();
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
      if (this.state.kind === 'sharing' && this.state.channel.kind === 'reserved') {
        this.setChannel({ kind: 'waiting', deliver: this.state.channel.deliver });
      }
    }
  };

  stop = () => {
    const { next, changed, channel } = stopSharing(this.state);
    if (!changed) return;
    this.state = next;
    this.cancelled.abort();
    if (channel) {
      if (channel.kind === 'running') channel.finish(unavailable);
      else if ('deliver' in channel) channel.deliver(null);
    }
    if (this.counts.size > 0) {
      const summary = [...this.counts.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, n]) => `${k}=${n}`)
        .join(' ');
      this.counts.clear();
      this.audit(`summary ${summary}`);
    }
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
