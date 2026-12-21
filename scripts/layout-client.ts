// Typed parent-side client for a desktop launched with --layout-stdio.
// The caller owns the process and its pipes. Never attach to another app.
import type { Readable, Writable } from 'node:stream';
import {
  inspectionRequest,
  captureLineLimit,
  inspectionPhaseMs,
  inspectionPipeOutput,
  type inspectionPolicy,
  type InspectionRequest,
  type InspectionView,
  type InspectionOutput,
  type PluginChoice,
} from '../packages/desktop-contract/src/contract/inspection.ts';

// receive() validates the operation and target before settling the call.
type Results = {
  [Op in InspectionRequest['op']]: Extract<InspectionOutput, Record<(typeof inspectionPolicy)[Op]['output'], unknown>>;
};
type Failure = Extract<InspectionOutput, { ok: false }>;
type ClientOperations = {
  [Op in InspectionRequest['op'] as (typeof inspectionPolicy)[Op]['sdk']]: (...args: never[]) => Promise<Results[Op] | Failure>;
};

// Use only a successful read. A pane index is local to this revision and
// must never be carried forward to another snapshot with the same shape.
export function locateView(snapshot: Results['layout.read'], selector: InspectionView) {
  const matches = snapshot.layout.panes.filter(
    ({ view, rect }) => rect && view && view.plugin === selector.plugin && view.kind === selector.kind && view.panel === selector.panel,
  );
  if (matches.length > 1) return { status: 'ambiguous' } as const;
  const [pane] = matches;
  if (!pane?.rect) return { status: 'missing' } as const;
  return {
    status: 'found',
    target: snapshot.target,
    index: pane.index,
    rect: pane.rect,
  } as const;
}

// A selected panel can be covered or pinned to a different workspace.
// Return bounds only when this exact snapshot supplied them.
export function locatePanel(snapshot: Results['layout.read'], selector: { id: string; command?: never } | { command: string; id?: never }) {
  const matches = snapshot.layout.panels.filter((p) => (selector.id !== undefined ? p.id === selector.id : p.command === selector.command));
  if (matches.length > 1) return { status: 'ambiguous' } as const;
  const [panel] = matches;
  if (!panel) return { status: 'missing' } as const;
  const { id, command, selected, rect } = panel;
  const info = { target: snapshot.target, id, command, selected };
  if (!selected || !rect) return { status: 'unmeasured', ...info } as const;
  return { status: 'found', ...info, selected, rect } as const;
}

type CloseReason = 'closed' | 'transport' | 'timeout' | 'unsolicited' | 'oversized' | 'invalid_frame' | 'invalid_response';

// A duplicate reply can match the same operation, window and revision.
// Only a completed exchange advances the id on this pipe.
type ClientState =
  | { kind: 'idle'; lastId: number }
  | { kind: 'closed'; reason: CloseReason }
  | {
      kind: 'waiting';
      id: number;
      request: InspectionRequest;
      resolve: (value: InspectionOutput) => void;
      deadline: number;
      timer: ReturnType<typeof setTimeout>;
      decoder: TextDecoder;
      line: string;
      bytes: number;
    };

// Two paired verification phases plus pipe delivery.
const timeoutMs = 2 * inspectionPhaseMs + 1000;

export function layoutClient(stdout: Readable, stdin: Writable) {
  const unavailable = { ok: false, error: 'unavailable' } as const;
  let state: ClientState = { kind: 'idle', lastId: 0 };
  const disconnected = () => end('transport');
  const ended = () => stdin.destroyed || stdin.writableEnded || stdout.destroyed || stdout.readableEnded;
  function end(reason: CloseReason) {
    if (state.kind === 'closed') return;
    const prev = state;
    state = { kind: 'closed', reason };
    stdout.off('data', receive).off('end', disconnected).off('close', disconnected).off('error', disconnected);
    stdin.off('finish', disconnected).off('close', disconnected).off('error', disconnected);
    if (prev.kind === 'waiting') {
      clearTimeout(prev.timer);
      prev.resolve(unavailable);
    }
  }
  function receive(chunk: Buffer | string) {
    if (state.kind !== 'waiting') return end('unsolicited');
    if (ended()) return disconnected();
    // A busy event loop may deliver data before an overdue timer runs.
    if (performance.now() >= state.deadline) return end('timeout');
    state.bytes += Buffer.byteLength(chunk);
    if (state.bytes > (state.request.op === 'window.capture' ? captureLineLimit : 65536)) return end('oversized');
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    const newline = bytes.indexOf(10);
    if (newline >= 0 && newline !== bytes.length - 1) return end('invalid_frame');
    try {
      if (newline < 0) {
        state.line += state.decoder.decode(bytes, { stream: true });
        return;
      }
      const reply: unknown = JSON.parse(state.line + state.decoder.decode(bytes.subarray(0, newline)));
      if (!inspectionPipeOutput(state.id, state.request, reply)) return end('invalid_response');
      const call = state;
      state = { kind: 'idle', lastId: call.id };
      clearTimeout(call.timer);
      call.resolve(reply.result);
    } catch {
      end('invalid_frame');
    }
  }
  stdin.once('finish', disconnected).once('close', disconnected).once('error', disconnected);
  stdout.once('end', disconnected).once('close', disconnected).once('error', disconnected).on('data', receive);
  if (ended()) disconnected();

  function request<T extends InspectionRequest>(message: T): Promise<Results[T['op']] | Failure>;
  async function request(message: InspectionRequest): Promise<InspectionOutput> {
    if (!inspectionRequest(message)) return { ok: false, error: 'invalid_request' };
    if (ended()) disconnected();
    if (state.kind !== 'idle') return unavailable;
    // Data already buffered before a write cannot be its reply.
    if (stdout.readableLength) {
      end('unsolicited');
      return unavailable;
    }
    if (state.lastId === Number.MAX_SAFE_INTEGER) {
      end('closed');
      return unavailable;
    }
    const id = state.lastId + 1;
    return new Promise((resolve) => {
      const call: ClientState = {
        kind: 'waiting',
        id,
        request: message,
        resolve,
        deadline: performance.now() + timeoutMs,
        timer: setTimeout(() => {
          if (state === call) end('timeout');
        }, timeoutMs),
        decoder: new TextDecoder('utf-8', { fatal: true }),
        line: '',
        bytes: 0,
      };
      state = call;
      try {
        stdin.write(JSON.stringify({ id, request: message }) + '\n');
      } catch {
        disconnected();
      }
    });
  }
  function atTarget<Op extends Exclude<InspectionRequest['op'], 'window.list' | 'plugins.apply'>>(op: Op) {
    return ({ window, revision }: { window: string; revision: number }) => request({ op, window, revision });
  }
  return {
    list: () => request({ op: 'window.list' }),
    capabilities: atTarget('window.capabilities'),
    read: atTarget('layout.read'),
    readPaneActivity: atTarget('panes.activity'),
    applyPluginSwitch: ({ window, revision }: { window: string; revision: number }, plugin: PluginChoice) =>
      request({ op: 'plugins.apply', window, revision, plugin }),
    listPlugins: atTarget('plugins.list'),
    showSidebar: atTarget('sidebar.show'),
    capture: atTarget('window.capture'),
    sample: atTarget('performance.sample'),
    close: () => end('closed'),
    closeReason: () => (state.kind === 'closed' ? state.reason : undefined),
  } satisfies ClientOperations & {
    close: () => void;
    closeReason: () => CloseReason | undefined;
  };
}
