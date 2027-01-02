// A fake Codex app-server for the adapter's tests, started as
// [process.execPath, this file]: it plays a recorded conversation
// (spec/vectors/chat/codex) to whatever client talks to it on its standard
// input and output. The client's requests are matched to the recording's
// by method (and their parameters, where several have the method); what
// the recording's app-server sent after a request is sent again, its
// answers renumbered to the client's ids. A request of the app-server in
// the recording waits for the client's answer before the rest is sent.
//
// The environment:
//
//   FAKE_DIR       where the fake records: started-N (one per process),
//                  recv-N.jsonl (every line the client sent), events-N.txt
//                  (eof, term, exit)
//   FAKE_SCRIPTS   the recordings, one per process started (the last one for
//                  those after), separated by ":"
//   FAKE_FALLBACK  recordings whose answers serve the requests the process's
//                  own does not have (not used up)
//   FAKE_MODE      ignore-eof: keep running when the input ends;
//                  ignore-term: keep running after SIGTERM
//   FAKE_CHILD     a file: the fake starts a process of its group that
//                  ignores SIGTERM (leftover.ts), which writes its pid there
//
// A recording's line {"dir": "in", "exit": N} ends the fake with status N;
// {"dir": "in", "gate": name} waits for the test; {"dir": "in", "raw":
// "..."} sends a line as it is; {"dir": "in", "big": N} sends a line of N
// bytes.
import { spawn } from 'node:child_process';
import { appendFileSync, openSync, closeSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { lines, stdio, type ScriptIO } from '../../testdata/scriptIO.ts';

interface Line {
  dir: string;
  gate?: string;
  msg?: Wire;
  raw?: string;
  big?: number;
  exit?: number;
}

type Wire = { id?: unknown; method?: string; params?: unknown; [k: string]: unknown };

/** What a segment does: send a line, or wait for the answer to a request
 * it sent (the recording's id of it, as JSON). */
type Step = { send: Line } | { await: string };

/** A request of the recording's client and what followed it. */
interface Segment {
  method: string;
  id: string;
  params: Record<string, unknown>;
  steps: Step[];
  used: boolean;
}

const hasID = (w: Wire) => w.id !== undefined && w.id !== null;

function load(path: string): { head: Step[]; segs: Segment[] } {
  const head: Step[] = [];
  const segs: Segment[] = [];
  let cur: Segment | null = null;
  for (const l of readFileSync(path, 'utf8').split('\n')) {
    if (l.trim() === '') continue;
    const sl = JSON.parse(l) as Line;
    const add = (st: Step) => (cur ? cur.steps.push(st) : head.push(st));
    if (sl.dir !== 'out') {
      add({ send: sl });
      continue;
    }
    const w = sl.msg;
    if (!w) continue;
    if (typeof w.method === 'string' && w.method !== '' && hasID(w)) {
      cur = { method: w.method, id: JSON.stringify(w.id), params: (w.params ?? {}) as Record<string, unknown>, steps: [], used: false };
      segs.push(cur);
    } else if (hasID(w) && w.method === undefined) {
      add({ await: JSON.stringify(w.id) });
    }
  }
  return { head, segs };
}

export async function playCodex(
  io: ScriptIO,
  script: string,
  fallback: string,
  hooks: { record: (line: string) => void; event: (name: string) => void; gate?: (name: string) => Promise<void> },
): Promise<number> {
  const { head, segs } = load(script);
  const fall: Segment[] = [];
  for (const f of fallback.split(':')) if (f) fall.push(...load(f).segs);
  /** The recording's request ids → the client's. */
  const ids = new Map<string, unknown>();

  const { event } = hooks;
  const write = io.out;
  const later: Wire[] = [];
  const closed = Promise.withResolvers<'closed'>();
  io.input.once('end', () => {
    event('eof');
    closed.resolve('closed');
  });
  const read = lines(io.input, hooks.record);
  async function next(): Promise<Wire | null> {
    const line = await read();
    return line === null ? null : (JSON.parse(line) as Wire);
  }

  /** The recording's request for w: the first unused one of its method whose
   * parameters have most in common with w's, else the fallback's. */
  function match(w: Wire): Segment | null {
    const params = (typeof w.params === 'object' && w.params !== null ? w.params : {}) as Record<string, unknown>;
    const pick = (list: Segment[], use: boolean): Segment | null => {
      let best: Segment | null = null;
      let score = -1;
      for (const s of list) {
        if (s.method !== w.method || (use && s.used)) continue;
        let k = 0;
        for (const [key, v] of Object.entries(s.params)) if (key in params && Bun.deepEquals(v, params[key])) k++;
        if (k > score) {
          best = s;
          score = k;
        }
      }
      if (best && use) best.used = true;
      return best;
    };
    return pick(segs, true) ?? pick(fall, false);
  }

  /** Defer client requests while a server request is waiting for its reply. */
  async function awaitAnswer(id: string): Promise<boolean> {
    for (;;) {
      const w = await next();
      if (w === null) return false;
      if (w.method === undefined && JSON.stringify(w.id) === id) return true;
      if (typeof w.method === 'string' && hasID(w)) later.push(w);
    }
  }

  /** Plays steps; resolves with an exit status when the fake ends. */
  async function play(steps: Step[]): Promise<number | null> {
    for (const st of steps) {
      if ('await' in st) {
        if (!(await awaitAnswer(st.await))) return 0;
        continue;
      }
      const l = st.send;
      if (l.exit !== undefined) {
        event('exit');
        return l.exit;
      }
      if (l.gate !== undefined) {
        if (!hooks.gate) throw new Error('a gate requires in-process playback');
        if ((await Promise.race([hooks.gate(l.gate), closed.promise])) === 'closed') return 0;
      } else if (l.raw !== undefined) write(l.raw);
      else if (l.big) write('x'.repeat(l.big));
      else if (l.msg) {
        const w = l.msg;
        if (w.method === undefined && hasID(w)) {
          // An answer: to the client's id of its request.
          const key = JSON.stringify(w.id);
          if (!ids.has(key)) continue;
          write(JSON.stringify({ ...w, id: ids.get(key) }));
          continue;
        }
        write(JSON.stringify(w));
      }
    }
    return null;
  }

  const c = await play(head);
  if (c !== null) return c;
  for (;;) {
    const w = later.length > 0 ? later.shift()! : await next();
    if (w === null) return 0;
    if (typeof w.method !== 'string' || !hasID(w)) continue;
    const seg = match(w);
    if (!seg) {
      write(JSON.stringify({ id: w.id, error: { code: -32600, message: 'fake: no recording of ' + w.method } }));
      continue;
    }
    ids.set(seg.id, w.id);
    const c = await play(seg.steps);
    if (c !== null) return c;
  }
}

if (import.meta.main) {
  const dir = process.env.FAKE_DIR!;
  let n = 1;
  for (; ; n++) {
    try {
      closeSync(openSync(join(dir, `started-${n}`), 'wx', 0o600));
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
  const scripts = (process.env.FAKE_SCRIPTS ?? '').split(':');
  const script = scripts[Math.min(n, scripts.length) - 1]!;
  const recv = join(dir, `recv-${n}.jsonl`);
  const events = join(dir, `events-${n}.txt`);
  appendFileSync(recv, '');
  appendFileSync(events, '');
  const mode = process.env.FAKE_MODE ?? '';

  const event = (s: string) => appendFileSync(events, s + '\n');
  if (process.env.FAKE_CHILD) {
    spawn(process.execPath, [join(import.meta.dir, 'leftover.ts'), process.env.FAKE_CHILD], { stdio: 'ignore' });
  }

  if (mode.includes('ignore-eof')) setInterval(() => {}, 1 << 30);

  process.on('SIGTERM', () => {
    event('term');
    if (!mode.includes('ignore-term')) process.exit(143);
  });

  const code = await playCodex(stdio(), script, process.env.FAKE_FALLBACK ?? '', {
    record: (line) => appendFileSync(recv, line + '\n'),
    event,
  });
  if (code === 0 && mode.includes('ignore-eof')) await new Promise(() => {});
  process.exit(code);
}
