// The Codex adapter's test harness.
//
// Codex's app-server schema as validators: the JSON schema Codex prints
// (spec/codex-app-server), kept verbatim, whose definitions (the top
// level's and v2's, one namespace) are made validators by zod's
// fromJSONSchema. The adapter reads Codex's messages leniently (members and
// values it does not know are passed over); these check that the
// recordings and what the adapter sends are what the pinned schema allows.
//
// The fake app-server (testdata/fakeappserver.ts) playing the recordings of
// spec/vectors/chat/codex or scripts made here, and a host (a Sink) that
// records what it gets, so that the adapter's events can be compared with
// the golden files (testdata/golden) of the same recordings.
import { afterEach } from 'bun:test';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from '../../../../../backend/shared/vendor/zod.ts';
import { NAME } from '../../../../../backend/shared/lib/brand.ts';
import { REPO_ROOT } from '../../../../../backend/shared/lib/repo.ts';
import * as chat from '../../../../../backend/shared/proto/chatproto/index.ts';
import { defaultHostSettings, type Event } from '../../../../../backend/shared/proto/chatproto/index.ts';
import { logs, RecordingSink, tempDir } from '../adapterFixture.ts';
import { AgentProcesses, type AgentProcess } from '../../agentproc.ts';
import type { PermissionAnswer, QuestionAnswer, StartParams } from '../../adapter.ts';
import { codexAdapter } from '../../codex/adapter.ts';
import type { CodexSession, CodexTiming } from '../../codex/session.ts';

export const SPEC = join(REPO_ROOT, 'spec', 'codex-app-server');
export const SCHEMA_FILE = 'codex_app_server_protocol.schemas.json';

type Definitions = Record<string, Record<string, unknown>>;

let defs: Definitions | undefined;
const validators = new Map<string, z.ZodType>();

/** The schema's definitions in one namespace: v2's, and the top level's
 * that v2 has not (those it has are the same type), every $ref to v2's
 * made one to the namespace's (zod resolves one level of definitions). */
function definitions(): Definitions {
  if (defs) return defs;
  const root = JSON.parse(readFileSync(join(SPEC, SCHEMA_FILE), 'utf8')) as { definitions: Definitions & { v2: Definitions } };
  const flat: Definitions = { ...root.definitions.v2 };
  for (const [k, v] of Object.entries(root.definitions)) if (k !== 'v2' && !(k in flat)) flat[k] = v;
  defs = JSON.parse(JSON.stringify(flat).replaceAll('"#/definitions/v2/', '"#/definitions/')) as Definitions;
  return defs;
}

/** The validator of a definition of the schema. */
export function validator(name: string): z.ZodType {
  let v = validators.get(name);
  if (!v) {
    const d = definitions();
    if (!d[name]) throw new Error(`the schema has no ${name}`);
    v = z.fromJSONSchema({
      $schema: 'http://json-schema.org/draft-07/schema#',
      definitions: d,
      ...d[name],
    } as z.core.JSONSchema.JSONSchema);
    validators.set(name, v);
  }
  return v;
}

/** Why value is not a name of the schema; "" when it is. */
export function invalid(name: string, value: unknown): string {
  const r = validator(name).safeParse(value);
  return r.success ? '' : `${name}: ${JSON.stringify(r.error.issues).slice(0, 2000)}`;
}

/** The definition of a request's params, of its answer (<Name>Response
 * beside <Name>Params) or of a notification's params, by its method: the
 * union's variant (ClientRequest, ServerRequest, ServerNotification) that
 * has it. */
export function paramsOf(union: string, method: string): string {
  type Ref = { $ref?: string; anyOf?: Ref[] };
  const u = definitions()[union] as { oneOf: Array<{ properties: { method: { enum: string[] }; params?: Ref } }> };
  const v = u.oneOf.find((x) => x.properties.method.enum[0] === method);
  if (!v) throw new Error(`${union} has no ${method}`);
  // The params, or the params or null.
  const p = v.properties.params;
  const ref = p?.$ref ?? p?.anyOf?.find((a) => a.$ref)?.$ref;
  if (!ref) throw new Error(`${union}: ${method} has no params`);
  return ref.replace('#/definitions/', '');
}

export const resultOf = (union: string, method: string): string => paramsOf(union, method).replace(/Params$/, 'Response');

// ---- the fake app-server and the recording host ----

export const VECTORS = join(REPO_ROOT, 'spec', 'vectors', 'chat', 'codex');
/** The golden files of the same recordings (testdata/golden): what the adapter makes of them. */
export const GOLDEN = join(import.meta.dir, 'testdata', 'golden');
const FAKE = join(import.meta.dir, 'testdata', 'fakeappserver.ts');

export const fixture = (name: string): string => join(VECTORS, name);
/** The recording whose answers (model/list, account/read) serve the
 * recordings that lack them. */
export const HANDSHAKE = fixture('01-handshake.jsonl');

/** The fakes' times: a fake ends at once, or never. */
export const TEST_TIMING: CodexTiming = { start: 10_000, interruptGrace: 200, usageEvery: 0, grace: 1000, term: 500, drain: 100 };

export { tempDir };

export type Msg = Record<string, unknown>;

export class TestSink extends RecordingSink {
  permAns: PermissionAnswer[] = [];
  questAns: QuestionAnswer[] = [];

  protected override permissionAnswer() {
    return this.permAns.shift();
  }

  protected override questionAnswer() {
    return this.questAns.shift();
  }

  count(match: (ev: Event) => boolean): number {
    return this.events.filter(match).length;
  }
}

export const turnEnds =
  (n: number) =>
  (k: TestSink): boolean =>
    k.count((ev) => ev.t === chat.EventType.Turn && (ev.state === chat.TurnState.End || ev.state === chat.TurnState.Error)) >= n;

/** v's JSON with its members sorted. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (typeof v !== 'object' || v === null) return JSON.stringify(v);
  return (
    '{' +
    Object.keys(v)
      .filter((k) => (v as Msg)[k] !== undefined)
      .sort()
      .map((k) => JSON.stringify(k) + ':' + canonical((v as Msg)[k]))
      .join(',') +
    '}'
  );
}

/** The events (their times left out) and the chat as the updates left it,
 * as the golden files' lines. */
export function records(k: TestSink): string[] {
  const lines = k.events.map((ev) => {
    const e = JSON.parse(JSON.stringify(ev)) as Msg;
    delete e.at;
    return canonical(e);
  });
  lines.push(canonical({ chat: JSON.parse(JSON.stringify(k.chat)) }));
  return lines;
}

/** The golden lines of a recording, as records makes them. */
export function goldenLines(name: string): string[] {
  return readFileSync(join(GOLDEN, name + '.golden'), 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => canonical(JSON.parse(l)));
}

/** The golden files (testdata/golden). */
export const goldens = (): string[] =>
  readdirSync(GOLDEN)
    .filter((f) => f.endsWith('.golden'))
    .map((f) => f.slice(0, -'.golden'.length));

/** A copy of a recording without the client's requests drop tells (by
 * method and the how-manieth of it), and with the pairs of replace
 * replaced. */
export function edited(name: string, drop?: (method: string, n: number) => boolean, ...replace: string[]): string {
  let text = readFileSync(fixture(name), 'utf8');
  for (let i = 0; i + 1 < replace.length; i += 2) text = text.replaceAll(replace[i]!, replace[i + 1]!);
  const seen = new Map<string, number>();
  const out: string[] = [];
  for (const l of text.split('\n')) {
    if (l.trim() === '') continue;
    const sl = JSON.parse(l) as { dir: string; msg?: Msg };
    const w = sl.msg;
    if (sl.dir === 'out' && w && typeof w.method === 'string' && w.id !== undefined) {
      const n = seen.get(w.method) ?? 0;
      seen.set(w.method, n + 1);
      if (drop?.(w.method, n)) continue;
    }
    out.push(l);
  }
  const path = join(tempDir('codex-script-'), name);
  writeFileSync(path, out.join('\n') + '\n', { mode: 0o600 });
  return path;
}

/** A script of the fake: what its client sends (out) and what it answers
 * and sends on its own (in). */
export class Script {
  static readonly THREAD = '00000000-0000-7000-8000-0000000000aa';
  readonly lines: string[] = [];
  private next = 0;

  line(v: Msg): void {
    this.lines.push(JSON.stringify(v));
  }

  /** A request of the client the fake answers; its id in the recording. */
  request(method: string): number {
    this.next++;
    this.line({ dir: 'out', msg: { id: this.next, method, params: {} } });
    return this.next;
  }

  reply(id: number, result: unknown): void {
    this.line({ dir: 'in', msg: { id, result } });
  }

  fail(id: number, message: string): void {
    this.line({ dir: 'in', msg: { id, error: { code: -32600, message } } });
  }

  notify(method: string, params: unknown): void {
    this.line({ dir: 'in', msg: { method, params } });
  }

  /** A request of the app-server; the fake waits for its answer. */
  ask(id: unknown, method: string, params: unknown): void {
    this.line({ dir: 'in', msg: { id, method, params } });
    this.line({ dir: 'out', msg: { id, result: {} } });
  }

  raw(l: string): void {
    this.line({ dir: 'in', raw: l });
  }

  /** Pauses script playback until FakeRun.release(name) is called (in-process). */
  gate(name: string): void {
    this.line({ dir: 'in', gate: name });
  }

  /** The handshake and a new thread. */
  static thread(): Script {
    const script = new Script();
    script.reply(script.request('initialize'), { userAgent: 'codex/0.171.0 (test)' });
    script.reply(script.request('thread/start'), { thread: { id: Script.THREAD }, model: 'gpt-6-luna', reasoningEffort: 'low' });
    return script;
  }

  startTurn(id: string): void {
    this.reply(this.request('turn/start'), { turn: { id, status: 'inProgress', items: [] } });
    this.turnStarted(id);
  }

  completeTurn(id: string, item?: Msg): void {
    this.startTurn(id);
    if (item) this.item(false, item);
    this.turnCompleted(id, 'completed');
  }

  planTurn(id: string): void {
    this.completeTurn(id, { type: 'plan', id: 'plan-' + id, text: '# Plan ' + id });
  }

  turnStarted(turn: string): void {
    this.notify('turn/started', { threadId: Script.THREAD, turn: { id: turn, status: 'inProgress', items: [] } });
  }

  turnCompleted(turn: string, status: string): void {
    this.notify('turn/completed', { threadId: Script.THREAD, turn: { id: turn, status, items: [] } });
  }

  item(started: boolean, it: Msg): void {
    this.notify(started ? 'item/started' : 'item/completed', { threadId: Script.THREAD, turnId: 't', item: it });
  }

  file(): string {
    const path = join(tempDir('codex-script-'), 'script.jsonl');
    writeFileSync(path, this.lines.join('\n') + '\n', { mode: 0o600 });
    return path;
  }
}

export const agentMessage = (id: string, text: string): Msg => ({ type: 'agentMessage', id, text, phase: 'final_answer' });

interface ScriptLine {
  dir: string;
  sleep?: number;
  gate?: string;
  msg?: Wire;
  raw?: string;
  big?: number;
  exit?: number;
}

type Wire = { id?: unknown; method?: string; params?: unknown; [k: string]: unknown };
type ScriptStep = { send: ScriptLine } | { await: string };
interface ScriptSegment {
  method: string;
  id: string;
  params: Record<string, unknown>;
  steps: ScriptStep[];
  used: boolean;
}

const wireHasID = (w: Wire) => w.id !== undefined && w.id !== null;

function loadScript(path: string): { head: ScriptStep[]; segs: ScriptSegment[] } {
  const head: ScriptStep[] = [];
  const segs: ScriptSegment[] = [];
  let cur: ScriptSegment | null = null;
  for (const l of readFileSync(path, 'utf8').split('\n')) {
    if (l.trim() === '') continue;
    const sl = JSON.parse(l) as ScriptLine;
    const add = (st: ScriptStep) => (cur ? cur.steps.push(st) : head.push(st));
    if (sl.dir !== 'out') {
      add({ send: sl });
      continue;
    }
    const w = sl.msg;
    if (!w) continue;
    if (typeof w.method === 'string' && w.method !== '' && wireHasID(w)) {
      cur = { method: w.method, id: JSON.stringify(w.id), params: (w.params ?? {}) as Record<string, unknown>, steps: [], used: false };
      segs.push(cur);
    } else if (wireHasID(w) && w.method === undefined) {
      add({ await: JSON.stringify(w.id) });
    }
  }
  return { head, segs };
}

interface InProcessRunRecord {
  received: Msg[];
  events: string[];
}

/** Fake app-servers playing scripts (the first process the first, and so
 * on), with fallback's answers for what they lack, and their records. Runs
 * in-process by default so standard tests spawn no child processes; pass
 * realProcess: true (or a non-empty mode / FAKE_CHILD) to spawn the OS
 * subprocess fixture. */
export class FakeRun {
  readonly dir = tempDir('codex-fake-');
  readonly argv = [process.execPath, FAKE];
  env: Record<string, string>;
  readonly procs: AgentProcesses;
  readonly log = logs();
  private readonly mode: string;
  private readonly realProcess: boolean;
  private readonly fallback: string;
  private readonly scripts: string[];
  private readonly inProcRuns: InProcessRunRecord[] = [];
  private readonly gates = new Map<string, { opened: boolean; waiters: Array<() => void> }>();
  private nextPid = 90_000;

  constructor(mode: string, fallback: string, ...scripts: string[]);
  constructor(mode: string, fallback: string, opts: { realProcess?: boolean }, ...scripts: string[]);
  constructor(mode: string, fallback: string, ...rest: Array<string | { realProcess?: boolean }>) {
    let realProcess = mode !== '';
    let scripts: string[];
    if (typeof rest[0] === 'object' && rest[0] !== null) {
      realProcess = realProcess || Boolean(rest[0].realProcess);
      scripts = rest.slice(1) as string[];
    } else {
      scripts = rest as string[];
    }
    this.mode = mode;
    this.realProcess = realProcess;
    this.fallback = fallback;
    this.scripts = scripts;
    this.env = {
      FAKE_DIR: this.dir,
      FAKE_SCRIPTS: scripts.join(':'),
      FAKE_MODE: mode,
      HOME: tempDir('codex-home-'),
      PATH: '/usr/bin:/bin',
      ...(fallback ? { FAKE_FALLBACK: fallback } : {}),
    };
    const realProcs = new AgentProcesses();
    this.procs = {
      spawn: (argv: string[], opts: { cwd: string; env: Record<string, string> }) => {
        if (this.realProcess || this.mode !== '' || opts.env.FAKE_CHILD) {
          return realProcs.spawn(argv, opts);
        }
        return Promise.resolve(this.spawnInProcess());
      },
      close: () => realProcs.close(),
      get size() {
        return realProcs.size;
      },
    } as unknown as AgentProcesses;
  }

  /** Releases a named Script.gate() for deterministic in-process sequencing. */
  release(name: string): void {
    let g = this.gates.get(name);
    if (!g) {
      g = { opened: true, waiters: [] };
      this.gates.set(name, g);
      return;
    }
    g.opened = true;
    for (const w of g.waiters.splice(0)) w();
  }

  private waitGate(name: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    let g = this.gates.get(name);
    if (!g) {
      g = { opened: false, waiters: [] };
      this.gates.set(name, g);
    }
    if (g.opened) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        signal.removeEventListener('abort', done);
        resolve();
      };
      g!.waiters.push(done);
      signal.addEventListener('abort', done, { once: true });
    });
  }

  private spawnInProcess(): AgentProcess {
    const idx = this.inProcRuns.length;
    const rec: InProcessRunRecord = { received: [], events: [] };
    this.inProcRuns.push(rec);
    const scriptPath = this.scripts[Math.min(idx, this.scripts.length - 1)]!;
    const { head, segs } = loadScript(scriptPath);
    const fall: ScriptSegment[] = [];
    for (const f of this.fallback.split(':')) if (f) fall.push(...loadScript(f).segs);

    const pid = ++this.nextPid;
    const ac = new AbortController();
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let stdoutCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const stdout = new ReadableStream<Uint8Array>({
      start(c) {
        stdoutCtrl = c;
      },
    });

    let gone = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let resolveExited!: () => void;
    const exited = new Promise<void>((r) => (resolveExited = r));

    const finish = (code: number | null, sig: NodeJS.Signals | null = null) => {
      if (gone) return;
      gone = true;
      exitCode = code;
      exitSignal = sig;
      ac.abort();
      try {
        stdoutCtrl.close();
      } catch {
        // already closed
      }
      resolveExited();
    };

    const writeOut = (s: string) => {
      if (gone) return;
      try {
        stdoutCtrl.enqueue(encoder.encode(s + '\n'));
      } catch {
        // closed
      }
    };

    const input: Wire[] = [];
    let wake: (() => void) | null = null;
    let eof = false;
    const later: Wire[] = [];
    let stdinBuf = '';

    const onEof = () => {
      if (eof) return;
      eof = true;
      rec.events.push('eof');
      const w = wake;
      wake = null;
      w?.();
      finish(0);
    };

    const stdin = new WritableStream<Uint8Array>({
      write(chunk) {
        stdinBuf += decoder.decode(chunk, { stream: true });
        for (let nl = stdinBuf.indexOf('\n'); nl >= 0; nl = stdinBuf.indexOf('\n')) {
          const line = stdinBuf.slice(0, nl);
          stdinBuf = stdinBuf.slice(nl + 1);
          if (line.trim() === '') continue;
          try {
            const parsed = JSON.parse(line) as Wire;
            rec.received.push(parsed as Msg);
            input.push(parsed);
          } catch {
            // not JSON: ignored
          }
          const w = wake;
          wake = null;
          w?.();
        }
      },
      close() {
        onEof();
      },
      abort() {
        onEof();
      },
    });

    const next = (): Promise<Wire | null> =>
      new Promise((resolve) => {
        const take = () => {
          if (input.length > 0) return resolve(input.shift()!);
          if (eof || gone) return resolve(null);
          wake = take;
        };
        take();
      });

    const match = (w: Wire): ScriptSegment | null => {
      const params = (typeof w.params === 'object' && w.params !== null ? w.params : {}) as Record<string, unknown>;
      const pick = (list: ScriptSegment[], use: boolean): ScriptSegment | null => {
        let best: ScriptSegment | null = null;
        let score = -1;
        for (const s of list) {
          if (s.method !== w.method || (use && s.used)) continue;
          let k = 0;
          for (const [key, v] of Object.entries(s.params)) if (key in params && canonical(v) === canonical(params[key])) k++;
          if (k > score) {
            best = s;
            score = k;
          }
        }
        if (best && use) best.used = true;
        return best;
      };
      return pick(segs, true) ?? pick(fall, false);
    };

    const awaitAnswer = async (id: string): Promise<boolean> => {
      for (;;) {
        const w = await next();
        if (w === null) return false;
        if (w.method === undefined && JSON.stringify(w.id) === id) return true;
        if (typeof w.method === 'string' && wireHasID(w)) later.push(w);
      }
    };

    const ids = new Map<string, unknown>();
    const play = async (steps: ScriptStep[]): Promise<number | null> => {
      for (const st of steps) {
        if (gone) return null;
        if ('await' in st) {
          if (!(await awaitAnswer(st.await))) return 1;
          continue;
        }
        const l = st.send;
        if (l.exit !== undefined) {
          rec.events.push('exit');
          return l.exit;
        }
        if (l.gate !== undefined) await this.waitGate(l.gate, ac.signal);
        else if (l.sleep) await new Promise((r) => setTimeout(r, l.sleep));
        else if (l.raw !== undefined) writeOut(l.raw);
        else if (l.big) writeOut('x'.repeat(l.big));
        else if (l.msg) {
          const w = l.msg;
          if (w.method === undefined && wireHasID(w)) {
            const key = JSON.stringify(w.id);
            if (!ids.has(key)) continue;
            writeOut(JSON.stringify({ ...w, id: ids.get(key) }));
            continue;
          }
          writeOut(JSON.stringify(w));
        }
      }
      return null;
    };

    void (async () => {
      const c = await play(head);
      if (c !== null) return finish(c);
      for (;;) {
        const w = later.length > 0 ? later.shift()! : await next();
        if (w === null || gone) return;
        if (!w || typeof w.method !== 'string' || !wireHasID(w)) continue;
        const seg = match(w);
        if (!seg) {
          writeOut(JSON.stringify({ id: w.id, error: { code: -32600, message: 'fake: no recording of ' + w.method } }));
          continue;
        }
        ids.set(seg.id, w.id);
        const rc = await play(seg.steps);
        if (rc !== null) return finish(rc);
      }
    })();

    return {
      pid,
      stdout,
      stdin,
      exited,
      get gone() {
        return gone;
      },
      stderr: () => '',
      status: () => {
        if (!gone) return '';
        if (exitSignal) return `signal: ${exitSignal}`;
        return `exit status ${exitCode ?? 0}`;
      },
      closeInput: () => onEof(),
      signal: (sig: NodeJS.Signals) => {
        if (sig === 'SIGTERM') rec.events.push('term');
        finish(null, sig);
      },
      stop: async () => {
        onEof();
        await exited;
      },
    } as unknown as AgentProcess;
  }

  /** What the client sent the n-th process, line by line. */
  received(n: number): Msg[] {
    if (this.inProcRuns[n - 1]) return this.inProcRuns[n - 1]!.received;
    let text = '';
    try {
      text = readFileSync(join(this.dir, `recv-${n}.jsonl`), 'utf8');
    } catch {
      return [];
    }
    return text
      .split('\n')
      .filter((l) => l.trim() !== '')
      .flatMap((l) => {
        try {
          return [JSON.parse(l) as Msg];
        } catch {
          return [];
        }
      });
  }

  /** The params of the client's requests of a method to the n-th process. */
  requests(n: number, method: string): Msg[] {
    return this.received(n)
      .filter((m) => m.method === method && m.id !== undefined)
      .map((m) => (m.params ?? {}) as Msg);
  }

  /** The client's answers to the app-server's requests to the n-th
   * process, by their ids as JSON. */
  replies(n: number): Map<string, Msg> {
    const out = new Map<string, Msg>();
    for (const m of this.received(n)) if (m.method === undefined && m.id !== undefined) out.set(JSON.stringify(m.id), m);
    return out;
  }

  /** What the n-th process saw happen to it (eof, term). */
  events(n: number): string[] {
    if (this.inProcRuns[n - 1]) return this.inProcRuns[n - 1]!.events;
    try {
      return readFileSync(join(this.dir, `events-${n}.txt`), 'utf8')
        .split(/\s+/)
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  started(): number {
    if (this.inProcRuns.length > 0) return this.inProcRuns.length;
    return readdirSync(this.dir).filter((f) => f.startsWith('started-')).length;
  }

  params(cwd: string, options: chat.Options = {}, resume = ''): StartParams {
    return {
      kind: 'codex',
      argv: this.argv,
      env: this.env,
      cwd,
      procs: this.procs,
      logger: this.log.logger,
      resume,
      sessionId: '',
      options,
      trusted: false,
      client: { name: NAME, version: '1.2.3' },
      settings: defaultHostSettings(),
    };
  }
}

export const PATIENCE = 10_000;
export const adapter = () => codexAdapter({ timing: TEST_TIMING });
export const text = (s: string) => [{ type: 'text', text: s }];

/** Register cleanup in the test file that owns the sessions. */
export function codexSessions() {
  const cleanups: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    for (const close of cleanups.splice(0)) await close();
  });
  async function launch(params: StartParams, sink: TestSink, a = adapter()) {
    const s = (await a.start(params, sink, AbortSignal.timeout(PATIENCE))) as CodexSession;
    cleanups.push(() => s.close(AbortSignal.timeout(5000)));
    return s;
  }
  async function start(input: Script | FakeRun, options: chat.Options = {}, resume = '') {
    const f = input instanceof Script ? new FakeRun('', HANDSHAKE, input.file()) : input;
    const k = new TestSink();
    const s = await launch(f.params(tempDir(), options, resume), k);
    return { f, s, k };
  }
  return { start, launch, cleanups };
}

/** The host records a prompt immediately only when it sees no turn or pending request. */
export async function prompt(s: CodexSession, message: string, body: string | unknown[], delivery?: chat.Delivery): Promise<void> {
  await s.prompt(
    {
      content: typeof body === 'string' ? text(body) : body,
      message,
      clientId: 'c-' + message,
      recorded: !s.busy,
      ...(delivery ? { delivery } : {}),
    },
    AbortSignal.timeout(PATIENCE),
  );
}

export async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error) {
    if (error instanceof chat.ChatProtoError) return error.code;
    throw error;
  }
  return 'none';
}

/** What every process of f was asked against the policies the adapter
 * keeps and the pinned schema: threads only read-only and asking the
 * user, turns with their policies, model and collaboration mode, never
 * excludeTmpdirEnvVar, approvals never with an amendment; every request and
 * every answer what the schema allows. The problems found. */
export function policyProblems(f: FakeRun): string[] {
  const out: string[] = [];
  for (let n = 1; n <= f.started(); n++) {
    for (const m of ['thread/start', 'thread/resume', 'thread/fork'])
      for (const p of f.requests(n, m))
        if (p.sandbox !== 'read-only' || p.approvalPolicy !== 'on-request' || p.approvalsReviewer !== 'user')
          out.push(`process ${n}: ${m} with ${JSON.stringify(p)}`);
    for (const p of f.requests(n, 'turn/start')) {
      const sp = p.sandboxPolicy as Msg | undefined;
      if (!sp || !p.collaborationMode || !p.approvalPolicy || p.approvalsReviewer !== 'user' || !p.model)
        out.push(`process ${n}: turn/start without its policies: ${JSON.stringify(p)}`);
      if (sp?.excludeTmpdirEnvVar === true) out.push(`process ${n}: excludeTmpdirEnvVar set`);
    }
    // The app-server's requests, by their ids, from the recording the
    // process played.
    for (const m of f.received(n)) {
      if (m.method !== undefined && m.id !== undefined) {
        const why = invalid('ClientRequest', m);
        if (why) out.push(`process ${n}: ${why}`);
      } else if (m.method !== undefined) {
        const why = invalid('ClientNotification', m);
        if (why) out.push(`process ${n}: ${why}`);
      } else if (m.result !== undefined) {
        const r = m.result as Msg;
        if ('decision' in r && typeof r.decision !== 'string') out.push(`process ${n}: a decision with an amendment: ${JSON.stringify(r)}`);
      }
    }
  }
  return out;
}
