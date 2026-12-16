// One optional delegation to the parent on the launch pipes.
// Never inherit this capability in a second launch or a replacement window.
import { waitForResult } from '../../backend/shared/lib/wait';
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
  inspectionAllowed,
  inspectionPolicy,
  inspectionEvents,
  layoutMcp,
  type InspectionGrant,
  type PluginChoice,
  type InspectionJob,
  type InspectionResult,
  type InspectionReply,
} from '@workspace/desktop-contract';

const unavailable = { ok: false, error: 'unavailable' } as const;
type Audit = (event: string) => void;
const duration = 60_000;
type Policy = (typeof inspectionPolicy)[keyof typeof inspectionPolicy];
type LaunchOptions = Partial<Pick<Granted['approved'], Extract<Policy, { flag: string }>['permission']>>;

function requested(options: LaunchOptions, rule: Policy) {
  return rule.flag === null || !!options[rule.permission];
}

function accepts(options: LaunchOptions, grant: Granted['approved'], binding: Binding) {
  return Object.values(inspectionPolicy).every((rule) => {
    const permission = grant[rule.permission];
    if (!permission) return true;
    if (!requested(options, rule) || (rule.localOnly && binding.kind !== 'local')) return false;
    if (rule.effect === 'preference') return binding.kind === 'local' && !!binding.actionFocused;
    if (rule.effect === 'capture') return !!binding.capture;
    return true;
  });
}
type Binding = {
  current: () => boolean;
  capture?: (plan: CapturePlan) => Promise<string | undefined>;
} & ({ kind: 'local'; actionFocused?: () => boolean } | { kind: 'paired' });
type Poll = (job: InspectionJob | null) => void;
type Channel =
  | { kind: 'idle' }
  | { kind: 'waiting' | 'reserved'; deliver: Poll }
  | { kind: 'running'; job: InspectionJob; finish: (value: InspectionResult) => void };
type Granted = {
  kind: 'granted';
  binding: Binding;
  approved: Exclude<InspectionGrant, false>;
  deadline: number;
  timer: ReturnType<typeof setTimeout>;
  claims: Map<string, number>;
  channel: Channel;
};
type Session = { kind: 'unbound' | 'closed' } | { kind: 'offered' | 'prompting'; binding: Binding } | Granted;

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

function available(state: Granted, op: InspectionJob['request']['op']) {
  if (!inspectionAllowed(state.approved, op)) return false;
  if (inspectionPolicy[op].localOnly && state.binding.kind !== 'local') return false;
  switch (inspectionPolicy[op].effect) {
    case 'preference':
      return state.binding.kind === 'local' && !state.claims.has(op) && !!state.binding.actionFocused?.();
    case 'capture':
      return !!state.binding.capture;
    case 'read':
    case 'sample':
      return true;
  }
}

export class LayoutDelegation {
  private state: Session = { kind: 'unbound' };
  claimAction(id: number): boolean {
    const state = this.state;
    if (state.kind !== 'granted' || state.channel.kind !== 'running' || state.binding.kind !== 'local') return false;
    const { job } = state.channel;
    const { op } = job.request;
    if (job.id !== id || inspectionPolicy[op].effect !== 'preference' || !available(state, op) || !this.live()) return false;
    state.claims.set(op, id);
    this.audit(inspectionEvents(op).consumed!);
    return true;
  }
  private matches(choice: PluginChoice) {
    const { pluginSwitch: requested } = this.options;
    return requested?.id === choice.id && requested.enabled === choice.enabled && requested.scope === choice.scope;
  }
  private readonly cancelled = new AbortController();
  get signal() {
    return this.cancelled.signal;
  }
  get bound() {
    return 'binding' in this.state;
  }

  async allow(confirm: () => Promise<InspectionGrant>): Promise<InspectionGrant> {
    if (this.state.kind !== 'offered' || !this.live()) return false;
    const { binding } = this.state;
    this.state = { kind: 'prompting', binding };
    try {
      const grant = await during(this.signal, confirm);
      if (
        grant &&
        inspectionAllowed(grant, 'window.list') &&
        accepts(this.options, grant, binding) &&
        (!grant.pluginSwitch || this.matches(grant.pluginSwitch)) &&
        this.live()
      ) {
        const timer = setTimeout(this.stop, duration);
        timer.unref();
        this.state = {
          kind: 'granted',
          binding,
          approved: grant,
          deadline: this.now() + duration,
          timer,
          channel: { kind: 'idle' },
          claims: new Map(),
        };
        const permissions = ['sidebar', 'activity', 'plugins', 'pluginSwitch', 'timing', 'capture'] as const;
        this.audit(['allowed', ...permissions.filter((key) => grant[key])].join('.'));
        return grant;
      }
    } catch {
      /* A closed dialog cannot grant access. */
    }
    this.stop();
    return false;
  }

  private serial = 0;
  constructor(
    private readonly audit: Audit,
    private readonly now = Date.now,
    private readonly options: LaunchOptions = {},
  ) {}

  offer(binding: Binding) {
    if (this.state.kind === 'closed' || this.state.kind === 'granted' || !binding.current()) return false;
    if (this.state.kind === 'unbound') this.state = { kind: 'offered', binding };
    return this.live();
  }

  private live() {
    const state = this.state;
    return (
      'binding' in state && state.binding.current() && (state.kind !== 'granted' || this.now() < state.deadline) && this.state === state
    );
  }

  // A renderer waits for one operation at a time. It returns the previous
  // response when it asks for the next. No backlog survives a cancellation.
  next(reply: InspectionReply | null): Promise<InspectionJob | null> {
    const state = this.state;
    if (state.kind !== 'granted') return Promise.resolve(null);
    if (!this.live()) {
      this.stop();
      return Promise.resolve(null);
    }
    const pending = state.channel;
    if (pending.kind === 'waiting' || pending.kind === 'reserved') return Promise.resolve(null);
    if (reply === null) {
      if (pending.kind !== 'idle') return Promise.resolve(null);
      return new Promise((deliver) => {
        state.channel = { kind: 'waiting', deliver };
      });
    }
    if (pending.kind !== 'running' || pending.job.id !== reply.id) {
      this.stop();
      return Promise.resolve(null);
    }
    const { request } = pending.job;
    const result = reply.result;
    if (
      !inspectionResponse(request, result) ||
      (result.ok && inspectionPolicy[request.op].effect === 'preference' && state.claims.get(request.op) !== pending.job.id) ||
      (result.ok && 'pluginSwitch' in result && !this.matches(result.pluginSwitch))
    ) {
      this.stop();
      return Promise.resolve(null);
    }
    // Hold the poll through delivery and the second observation of a capture.
    return new Promise((deliver) => {
      state.channel = { kind: 'reserved', deliver };
      pending.finish(result);
    });
  }

  request = async (raw: unknown): Promise<InspectionOutput> => {
    const state = this.state;
    if (state.kind === 'closed') return unavailable;
    if (!inspectionRequest(raw)) return { ok: false, error: 'invalid_request' };
    if (state.kind !== 'granted') {
      this.audit('denied');
      return { ok: false, error: 'forbidden' };
    }
    if (!this.live()) {
      this.stop();
      return unavailable;
    }
    if (!available(state, raw.op)) {
      this.audit(inspectionEvents(raw.op).denied);
      return { ok: false, error: 'forbidden' };
    }
    if (state.channel.kind !== 'waiting') return unavailable;
    state.channel = { kind: 'reserved', deliver: state.channel.deliver };
    const ask = () => {
      if (state.channel.kind !== 'reserved' || !this.live()) return Promise.resolve<InspectionResult>(unavailable);
      const { deliver } = state.channel;
      const job = { request: raw, id: ++this.serial };
      return new Promise<InspectionResult>((finish) => {
        state.channel = { kind: 'running', job, finish };
        deliver(job);
      });
    };
    const timeout = setTimeout(this.stop, inspectionPhaseMs);
    timeout.unref();
    try {
      const result = await ask();
      if (!this.live()) {
        this.stop();
        return unavailable;
      }
      if (result.ok && 'capabilities' in result) {
        // The renderer cannot see compositor ownership or consumption.
        // A status reply reports the intersection and never changes a grant.
        const offered = result.capabilities;
        const optional = (op: 'plugins.apply' | 'plugins.list' | 'panes.activity' | 'sidebar.show') =>
          inspectionAllowed(state.approved, op) ? { [op]: offered[op] === true && available(state, op) } : {};
        this.audit(inspectionEvents('window.capabilities').success);
        return {
          ok: true,
          target: result.target,
          capabilities: {
            'layout.read': true,
            ...optional('plugins.apply'),
            ...optional('plugins.list'),
            ...optional('panes.activity'),
            ...optional('sidebar.show'),
            'performance.sample': offered['performance.sample'] && inspectionAllowed(state.approved, 'performance.sample'),
            'window.capture': offered['window.capture'] && available(state, 'window.capture'),
          },
        };
      }
      if (result.ok && 'capturePlan' in result) {
        // Consume the one-shot before asking the compositor, even on failure.
        const capture = state.binding.capture;
        state.binding.capture = undefined;
        if (!capture) return unavailable;
        this.audit(inspectionEvents('window.capture').consumed!);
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
          this.audit(inspectionEvents('window.capture').success);
          return output;
        } catch {
          return unavailable;
        }
      }
      this.audit(inspectionEvents(raw.op)[result.ok ? 'success' : 'denied']);
      return result;
    } finally {
      clearTimeout(timeout);
      if (this.state === state && state.channel.kind === 'reserved') state.channel = { kind: 'waiting', deliver: state.channel.deliver };
    }
  };

  stop = () => {
    const state = this.state;
    if (state.kind === 'closed') return;
    this.state = { kind: 'closed' };
    this.cancelled.abort();
    if (state.kind === 'granted') {
      clearTimeout(state.timer);
      const channel = state.channel;
      if (channel.kind === 'running') channel.finish(unavailable);
      else if ('deliver' in channel) channel.deliver(null);
    }
    this.audit('closed');
  };
}

// One JSON object per line. Pause input while waiting for either process.
// One launch has a fixed lifetime and a bounded operation count even if
// neither end of a pipe ever closes.
export function serveLayout(input: Readable, output: Writable, mode: 'stdio' | 'mcp', audit: Audit, options: LaunchOptions = {}) {
  const session = new LayoutDelegation(audit, undefined, options);
  const dispatch =
    mode === 'mcp'
      ? layoutMcp(
          session.request,
          desktopLayoutOperations.filter(({ op }) => requested(options, inspectionPolicy[op])),
        )
      : session.request;
  let tail = Buffer.alloc(0);
  let count = 0;
  let ended = false;
  const close = () => {
    if (ended) return;
    ended = true;
    clearTimeout(lifetime);
    session.stop();
    input.off('data', receive);
    input.pause();
    input.off('end', close);
    input.off('close', close);
    output.off('close', close);
    tail = Buffer.alloc(0);
  };
  const lifetime = setTimeout(close, 180_000);
  lifetime.unref();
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
      if (++count > 256) return close();
      const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(start, end)));
      start = end + 1;
      const envelope = mode === 'stdio' ? inspectionPipeRequest.safeParse(raw).data : undefined;
      const result = await dispatch(envelope?.request ?? raw);
      if (ended || result === undefined) continue;
      const line = JSON.stringify(envelope ? { id: envelope.id, result } : result) + '\n';
      if (Buffer.byteLength(line) > (options.capture ? captureLineLimit : 65536)) return close();
      await new Promise<void>((resolve, reject) => output.write(line, (e) => (e ? reject(e) : resolve())));
    }
  };
  input.on('error', close).once('end', close).once('close', close);
  output.on('error', close).once('close', close);
  input.on('data', receive);
  return { session, close };
}

// The requester supplies no plugin, scope or direction after launch.
// In particular a malformed machine choice cannot become a global edit.
export function launchPluginChoice(args: string[]): PluginChoice | undefined {
  const flag = inspectionPolicy['plugins.apply'].flag;
  const switches = args.filter((a) => a === flag || a.startsWith(flag + '='));
  if (switches.length !== 1 || args.includes('--layout-paired')) return;
  const match = /^([a-z][a-z0-9]{0,127}):(machine:)?(on|off|inherit)$/.exec(switches[0]!.slice(flag.length + 1));
  if (!match) return;
  const id = match[1]!;
  if (match[2]) return { id, scope: 'machine', enabled: match[3] === 'inherit' ? null : match[3] === 'on' };
  if (match[3] !== 'inherit') return { id, enabled: match[3] === 'on' };
}

export function layoutOptions(args: string[]): LaunchOptions {
  const paired = args.includes('--layout-paired');
  const options: LaunchOptions = {};
  for (const rule of Object.values(inspectionPolicy)) {
    if (rule.flag === null || (paired && rule.localOnly)) continue;
    if (rule.permission === 'pluginSwitch') {
      const choice = launchPluginChoice(args);
      if (choice) options.pluginSwitch = choice;
    } else if (args.includes(rule.flag)) options[rule.permission] = true;
  }
  return options;
}

export function launchLayout(args: string[], audit: Audit) {
  const flags = args.filter((a) => a === '--layout-stdio' || a === '--layout-mcp');
  if (flags.length !== 1) return;
  try {
    for (const fd of [0, 1]) {
      const stat = fstatSync(fd);
      if (!stat.isFIFO() && !stat.isSocket()) return;
    }
    const paired = args.includes('--layout-paired');
    const options = layoutOptions(args);
    return {
      paired,
      ...options,
      ...serveLayout(process.stdin, process.stdout, flags[0] === '--layout-mcp' ? 'mcp' : 'stdio', audit, options),
    };
  } catch {
    audit('unavailable');
    return;
  }
}
