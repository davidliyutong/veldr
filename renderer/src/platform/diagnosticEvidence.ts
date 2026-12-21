import { mainWindow } from '@workspace/ui/window';
// Per-renderer evidence. No object labels, arguments, paths, identifiers or
// wall clocks enter this buffer. Entry numbers have no authority elsewhere.
import minima from '../../../spec/task-resources.json';

type Scenario = 'plugin-activation' | 'plugin-subscription' | 'project-scan' | 'latex-compile' | 'tool-layout';
type Phase = 'start' | 'invalidated' | 'discarded' | 'committed' | 'cancelled' | 'failed' | 'measured';
type Geometry = { width: number; overflow: number; viewport: number; scale: number };
type Compile = { prepareMs: number; compileMs: number };
type Walk = { scanMs: number; visited: number; directories: number; pendingCalls: number };
type Resources = typeof minima.counters & { lastCancellation?: typeof minima.cancellation & { released: boolean } };
type TaskReply = { node?: { resources?: { lastCancellation?: { matched?: unknown } } } };
interface TaskLink {
  key?: string;
  previous?: number;
}
interface Execution {
  cancelledAction?: number;
  hubMs: number;
  node?: (Compile | Walk) & { resources?: Resources };
  outcome?: 'complete' | 'limit' | 'partial' | 'timeout';
}

const bounded = (n: unknown, limit: number): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= limit;

// Use the same allowlist of counters as the node protocol. Keep timing
// evidence even when an older peer omits resource accounting.
function counters<T extends Record<string, number>>(input: NoInfer<T>, minimum: T) {
  const result = { ...minimum };
  for (const key of Object.keys(minimum) as (keyof T)[]) {
    const n = input[key];
    if (!bounded(n, Number.MAX_SAFE_INTEGER) || n < minimum[key]!) return;
    result[key] = n;
  }
  return result;
}

function resourceFields(input: Execution['node']) {
  const source = input?.resources;
  if (!source) return {};
  const resources = counters(source, minima.counters);
  if (!resources) return {};
  const held = resources.running + resources.draining;
  if (held > resources.capacity || (!held && resources.oldestMs)) return {};
  const last = source.lastCancellation;
  if (last && resources.cancelled && typeof last.released === 'boolean' && (last.released || resources.draining)) {
    const durations = counters(last, minima.cancellation);
    if (durations) return { resources: { ...resources, lastCancellation: { ...durations, released: last.released } } };
  }
  return { resources };
}

// The reply belongs to this action by request identity. Never forward an
// open-ended remote object into the diagnostic buffer.
function executionOf(scenario: Scenario, input: unknown): Execution | undefined {
  const value = input as Partial<Execution> | undefined;
  if (!bounded(value?.hubMs, 60_000)) return;
  const hubMs = value.hubMs;
  if (scenario === 'latex-compile') {
    const node = value.node as Compile | undefined;
    if (bounded(node?.prepareMs, 60_000) && bounded(node?.compileMs, 60_000))
      return { hubMs, node: { prepareMs: node.prepareMs, compileMs: node.compileMs, ...resourceFields(value.node) } };
    return { hubMs };
  }
  if (scenario === 'project-scan') {
    const node = value.node as Walk | undefined;
    const outcome = value.outcome;
    if (outcome !== 'complete' && outcome !== 'limit' && outcome !== 'partial' && outcome !== 'timeout') return;
    if (
      bounded(node?.scanMs, 60_000) &&
      bounded(node.visited, 100_000) &&
      bounded(node.directories, node.visited + 1) &&
      bounded(node.pendingCalls, 100_003)
    ) {
      const { scanMs, visited, directories, pendingCalls } = node;
      return { hubMs, outcome, node: { scanMs, visited, directories, pendingCalls, ...resourceFields(value.node) } };
    }
    return { hubMs, outcome };
  }
}

// Copy only the measured fields, even when a caller passes a richer object.
function layoutOf(geometry: Geometry | undefined) {
  if (!geometry) return;
  const { width, overflow, viewport, scale } = geometry;
  if ([width, overflow, viewport, scale].every((n) => bounded(n, 65535))) return { width, overflow, viewport, scale };
}
const stages = ['inputs', 'request', 'decode', 'load', 'activate', 'ready'] as const;
type Stage = (typeof stages)[number];
const cancellations = ['user', 'inputs-changed', 'view-closed', 'replaced'] as const;
const failures = [
  'compiler',
  'detached',
  'watch-unavailable',
  'input-limit',
  'forbidden',
  'timeout',
  'busy',
  'unavailable',
  'unknown',
] as const;
const reasons = [...cancellations, ...failures, 'suspended', 'deactivated', 'exception'] as const;
interface Step {
  stage?: Stage;
  stageMs?: number;
  reason?: (typeof reasons)[number];
  execution?: Execution;
  seq: number;
  action: number;
  parent?: number;
  owner: number;
  phase: Phase;
  scenario: Scenario;
  elapsedMs: number;
  geometry?: Geometry;
}
const LIMIT = 512;
const KEEP_MS = 15 * 60_000;
const MAX_PER_SECOND = 128;
const MAX_BYTES = 128 * 1024;
const ignored = Object.assign((_phase: Phase, _geometry?: Geometry, _execution?: unknown, _reason?: Step['reason']) => {}, {
  stage: (_next: Stage) => {},
});

export function evidenceRecorder(now = () => performance.now(), enabled = true) {
  let owners = new WeakMap<object, number>();
  let seq = 0,
    nextOwner = 0,
    epoch = 0,
    bytes = 0,
    dropped = 0,
    second = -1,
    count = 0;
  const events: { at: number; step: Step; bytes: number; cancelKey?: string }[] = [];
  let expiry: ReturnType<typeof setTimeout> | undefined;
  function scheduleExpiry() {
    if (typeof mainWindow() === 'undefined' || !events.length || expiry !== undefined) return;
    expiry = setTimeout(
      () => {
        expiry = undefined;
        prune(now());
        scheduleExpiry();
      },
      Math.max(1, Math.ceil(events[0]!.at + KEEP_MS - now())),
    );
  }
  function prune(at: number) {
    while (events.length && (events[0]!.at <= at - KEEP_MS || events.length > LIMIT || bytes > MAX_BYTES)) {
      bytes -= events.shift()!.bytes;
      dropped++;
    }
  }
  function begin(scenario: Scenario, instance: object, link?: TaskLink) {
    if (!enabled) return ignored;
    const created = now();
    const generation = epoch;
    let owner = owners.get(instance);
    if (!owner) owners.set(instance, (owner = ++nextOwner));
    const action = seq + 1;
    let parent: number | undefined;
    let stage: Stage | undefined;
    let since = created;
    const write = (phase: Phase, geometry?: Geometry, input?: unknown, reason?: Step['reason']) => {
      if (epoch !== generation) return;
      const at = now();
      const n = ++seq;
      const sec = Math.floor(at / 1000);
      if (sec !== second) {
        second = sec;
        count = 0;
      }
      if (++count > MAX_PER_SECOND) {
        dropped++;
        return;
      }
      const execution = phase === 'committed' || phase === 'failed' ? executionOf(scenario, input) : undefined;
      // A node can acknowledge a match, but cannot choose a renderer
      // action number or resurrect a cancellation that already expired.
      const previous = link?.previous;
      if (
        previous !== undefined &&
        execution?.node?.resources?.lastCancellation &&
        (input as TaskReply | undefined)?.node?.resources?.lastCancellation?.matched === true &&
        events.some((e) => e.step.action === previous && e.cancelKey && e.at > at - KEEP_MS)
      )
        execution.cancelledAction = previous;
      const layout = scenario === 'tool-layout' && phase === 'measured' ? layoutOf(geometry) : undefined;
      const step: Step = {
        ...(stage ? { stage, stageMs: Math.max(0, Math.round(at - since)) } : {}),
        ...(reason && reasons.includes(reason) ? { reason } : {}),
        ...(execution ? { execution } : {}),
        seq: n,
        action,
        parent,
        owner,
        phase,
        scenario,
        elapsedMs: Math.max(0, Math.round(at - created)),
        ...(layout ? { geometry: layout } : {}),
      };
      const cancelKey = phase === 'cancelled' && parent === action ? link?.key : undefined;
      const size = JSON.stringify(step).length + (cancelKey?.length ?? 0);
      events.push({ at, step, bytes: size, cancelKey });
      bytes += size;
      parent = n;
      prune(at);
      scheduleExpiry();
    };
    write('start');
    return Object.assign(write, {
      stage(next: Stage) {
        if (epoch !== generation || stage === next || !stages.includes(next)) return;
        stage = next;
        since = now();
      },
    });
  }
  return {
    begin,
    get enabled() {
      return enabled;
    },
    // The result and the lifetime of any retained watches are distinct.
    // Aborting after a result releases resources without changing the outcome.
    task(scenario: 'project-scan' | 'latex-compile', instance: object) {
      const ctl = new AbortController();
      const link: TaskLink = {};
      const generation = epoch;
      const trace = begin(scenario, instance, link);
      let ended = false;
      function finish(phase: 'committed' | 'failed' | 'cancelled', input?: unknown, reason?: Step['reason']) {
        if (ended) return;
        ended = true;
        trace(phase, undefined, input, reason);
        link.key = undefined;
      }
      return {
        // Only the actual scan or compile sends a key. Source reads,
        // tool probes and requests made without recording stay unchanged.
        headers(): Record<string, string> {
          if (ended || !enabled || generation !== epoch) return {};
          prune(now());
          const owner = owners.get(instance);
          const last = events.findLast(
            (e) => e.cancelKey && e.step.action >= events[0]!.step.seq && e.step.owner === owner && e.step.scenario === scenario,
          );
          link.previous = last?.step.action;
          link.key = Array.from(crypto.getRandomValues(new Uint8Array(16)), (v) => v.toString(16).padStart(2, '0')).join('');
          return { 'X-Task-Trace': last ? link.key + ':' + last.cancelKey : link.key };
        },
        signal: ctl.signal,
        stage: trace.stage,
        abort(reason: (typeof cancellations)[number]) {
          finish('cancelled', undefined, reason);
          ctl.abort();
        },
        commit(input?: unknown) {
          finish('committed', input);
        },
        fail(reason: unknown, options?: { execution?: unknown; retainWatches?: boolean }) {
          if (ended) return;
          finish('failed', options?.execution, failures.find((v) => v === reason) ?? 'unknown');
          if (!options?.retainWatches) ctl.abort();
        },
      };
    },
    setEnabled(value: boolean) {
      if (value !== enabled) {
        enabled = value;
        this.clear();
      }
    },
    snapshot() {
      prune(now());
      const steps = structuredClone(events.map((e) => e.step));
      // A matched reply can outlive the original request. Task keys require
      // a recorded start, whose sequence is the action number.
      for (const { execution } of steps) {
        if (execution?.cancelledAction !== undefined && execution.cancelledAction < steps[0]!.seq) delete execution.cancelledAction;
      }
      return { steps, dropped };
    },
    clear() {
      clearTimeout(expiry);
      expiry = undefined;
      epoch++;
      owners = new WeakMap();
      events.length = 0;
      seq = nextOwner = bytes = dropped = count = 0;
    },
  };
}

export const evidence = evidenceRecorder(undefined, false);

export function recordToolLayout(row: HTMLElement) {
  if (!evidence.enabled) return;
  const size = (v: number) => (Number.isFinite(v) ? Math.max(0, Math.min(65535, Math.round(v))) : 0);
  const width = row.clientWidth;
  evidence.begin('tool-layout', row)('measured', {
    width: size(width),
    overflow: size(row.scrollWidth - width),
    viewport: size(mainWindow().innerWidth),
    scale: size(mainWindow().devicePixelRatio * 100),
  });
}
