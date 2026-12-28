// The ACP adapter's test harness: scripts of the fake agent
// (testdata/fakeagent.ts) made of the recordings in spec/vectors/chat/acp,
// and a host (a Sink) that records what it gets, so that the adapter's
// records can be compared with the golden files (testdata/golden) made of
// the same recordings.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as chat from '../../../../../backend/shared/proto/chatproto/index.ts';
import type { Logger } from '../../../../../backend/shared/lib/log.ts';
import { cancelled, RecordingSink, tempDir } from '../adapterFixture.ts';
import { ScriptedAgents } from '../scriptedAgent.ts';
import { playAcp, type Step } from './testdata/fakeagent.ts';
import { AgentProcesses } from '../../agentproc.ts';
import type { PermissionAnswer, PermissionRequest, QuestionAnswer, StartParams } from '../../adapter.ts';

const REPO = join(import.meta.dir, '..', '..', '..', '..', '..');
const VECTORS = join(REPO, 'spec', 'vectors', 'chat', 'acp');
/** The golden files of the same scenarios (testdata/golden): what the adapter makes of them. */
export const GOLDEN = join(import.meta.dir, 'testdata', 'golden');
const FAKE = join(import.meta.dir, 'testdata', 'fakeagent.ts');

export type Msg = Record<string, unknown>;

export type { Step };
export { logs, tempDir } from '../adapterFixture.ts';

/** A recording of spec/vectors/chat/acp as steps, its working directory
 * /work made dir. */
export function recording(agent: string, name: string, dir: string): Step[] {
  return readFileSync(join(VECTORS, agent, name + '.jsonl'), 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => {
      const r = JSON.parse(l) as { dir: string; msg: unknown };
      return { dir: r.dir, msg: JSON.parse(JSON.stringify(r.msg).replaceAll('"/work', '"' + dir)) as Msg };
    });
}

/** steps without the messages of a method, and the answers to the calls of
 * it. */
export function without(steps: Step[], method: string): Step[] {
  const ids = new Set<string>();
  return steps.filter((s) => {
    const w = s.msg ?? {};
    if (w.method === method) {
      if (s.dir === 'out' && 'id' in w) ids.add(JSON.stringify(w.id));
      return false;
    }
    return !(w.method === undefined && s.dir === 'in' && ids.has(JSON.stringify(w.id)));
  });
}

/** Changes the message of the first step for which fn returns true. */
export function edit(steps: Step[], fn: (m: Msg) => boolean): void {
  for (const s of steps) if (s.msg && fn(s.msg)) return;
  throw new Error('edit: no step changed');
}

/** A step of a message given as JSON text. */
export const msgLine = (dir: string, msg: string): Step => ({ dir, msg: JSON.parse(msg) as Msg });

/** steps from the first client message of method on. */
export function from(steps: Step[], method: string): Step[] {
  const i = steps.findIndex((s) => s.dir === 'out' && s.msg?.method === method);
  return i < 0 ? [] : steps.slice(i);
}

/** The content of the first session/prompt of steps. */
export function promptOf(steps: Step[]): unknown[] {
  const s = steps.find((s) => s.dir === 'out' && s.msg?.method === 'session/prompt');
  if (!s) throw new Error('no prompt');
  return (s.msg!.params as { prompt: unknown[] }).prompt;
}

/** The client's answers to the permissions of steps, in order: the option
 * chosen, "" for cancelled. */
export function answers(steps: Step[]): string[] {
  const out: string[] = [];
  const asked = new Set<string>();
  for (const s of steps) {
    const w = s.msg ?? {};
    if (s.dir === 'in' && w.method === 'session/request_permission') asked.add(JSON.stringify(w.id));
    else if (s.dir === 'out' && w.method === undefined && asked.has(JSON.stringify(w.id))) {
      const r = w.result as { outcome?: { optionId?: string } } | undefined;
      out.push(r?.outcome?.optionId ?? '');
    }
  }
  return out;
}

/** A Sink that records what a host gets, with the test's directory written
 * /work: {event} and {permission} in their order, and the chat as the
 * updates left it ({chat}, last). */
export class Host extends RecordingSink {
  readonly dir: string;
  readonly recs: Msg[] = [];
  /** The permissions' answers in order: an option, or "" to wait for the
   * cancel. */
  answers: Array<string | Promise<string>> = [];
  asked?: (r: PermissionRequest) => void;
  private seen = 0;

  constructor(dir: string) {
    super();
    this.dir = dir;
  }

  private record(kind: string, v: unknown): void {
    this.recs.push(JSON.parse(JSON.stringify({ [kind]: v }).replaceAll(this.dir, '/work')) as Msg);
  }

  override event(ev: chat.Event): void {
    this.record('event', ev);
    super.event(ev);
  }

  override async permission(r: PermissionRequest, signal: AbortSignal): Promise<PermissionAnswer> {
    this.record('permission', { kind: r.kind, toolCall: r.toolCall, options: r.options, parent: r.parent });
    const answer = this.answers.shift() ?? '';
    this.perms.push(r);
    this.changed();
    this.asked?.(r);
    if (answer === '') return cancelled(signal);
    return { option: typeof answer === 'string' ? answer : await answer };
  }

  override async question(): Promise<QuestionAnswer> {
    throw new Error('no questions in ACP');
  }

  /** Takes events until one that want takes. */
  async await(what: string, want: (ev: chat.Event) => boolean, ms = 10_000): Promise<chat.Event> {
    let event!: chat.Event;
    await this.wait(
      what,
      () => {
        while (this.seen < this.events.length) {
          event = this.events[this.seen++]!;
          if (want(event)) return true;
        }
        return false;
      },
      ms,
    );
    return event;
  }

  async permissionAfter(n: number, ms = 10_000): Promise<PermissionRequest> {
    await this.wait('permission', () => this.perms.length > n, ms);
    return this.perms[n]!;
  }

  /** What the host got, as JSON values, the chat last: as the golden
   * files' lines. */
  lines(): Msg[] {
    return [...this.recs, JSON.parse(JSON.stringify({ chat: this.chat }).replaceAll(this.dir, '/work')) as Msg];
  }
}

/** The golden lines of a scenario. */
export function golden(name: string): Msg[] {
  return readFileSync(join(GOLDEN, name + '.jsonl'), 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as Msg);
}

/** Writes steps where the fake reads them. */
function writeScript(steps: Step[]): string {
  const path = join(tempDir('acp-script-'), 'script.jsonl');
  writeFileSync(path, steps.map((s) => JSON.stringify(s)).join('\n') + '\n', { mode: 0o600 });
  return path;
}

/** The start params of the fake playing steps in dir. */
export function fakeParams(dir: string, steps: Step[], logger: Logger, env: Record<string, string> = {}): StartParams {
  const real = steps.some((step) => step.dir === 'child' || step.dir === 'stubborn');
  return {
    kind: 'test',
    argv: [process.execPath, FAKE],
    env: { ...(real && { ACP_FAKE_SCRIPT: writeScript(steps) }), HOME: tempDir('acp-home-'), PATH: '/usr/bin:/bin', ...env },
    cwd: dir,
    procs: real ? new AgentProcesses() : new ScriptedAgents((io) => playAcp(steps, io)),
    logger,
    resume: '',
    sessionId: '',
    options: {},
    trusted: false,
    client: { name: 'test-client', version: '1.0' },
    settings: chat.defaultHostSettings(),
  };
}
