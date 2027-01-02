// Run a recorded program at the same byte-stream boundary as a Pipe holder.
// Process-group and signal tests use AgentProcesses and the standalone program.
import { PassThrough } from 'node:stream';
import { AgentProcesses, STDERR_KEEP, Tail, type AgentProcess } from '../agentproc.ts';
import type { ScriptIO } from './testdata/scriptIO.ts';

type Play = (io: ScriptIO, argv: string[], env: Record<string, string>, pid: number) => Promise<number>;

export class ScriptedAgents extends AgentProcesses {
  private readonly active = new Set<AgentProcess>();
  private nextPid = 1 << 30;
  private readonly play: Play;

  constructor(play: Play) {
    super();
    this.play = play;
  }

  override forSession() {
    return this;
  }

  override async spawn(argv: string[], opts: Parameters<AgentProcesses['spawn']>[1]): Promise<AgentProcess> {
    opts.signal?.throwIfAborted();
    const pid = ++this.nextPid;
    const input = new PassThrough();
    const tail = new Tail(STDERR_KEEP);
    const exit = Promise.withResolvers<void>();
    let status = '';
    let output: ReadableStreamDefaultController<Uint8Array> | undefined;
    const stdout = new ReadableStream<Uint8Array>({
      start(controller) {
        output = controller;
      },
      cancel() {
        output = undefined;
      },
    });
    const closeInput = () => {
      if (!input.writableEnded) input.end();
    };
    const finish = (result: string) => {
      if (status) return;
      status = result;
      closeInput();
      output?.close();
      output = undefined;
      this.active.delete(proc);
      exit.resolve();
    };
    const proc: AgentProcess = {
      pid,
      supervisor: pid,
      stdout,
      stdin: new WritableStream<Uint8Array>({
        write(data) {
          if (input.writableEnded) throw new Error('agent input closed');
          input.write(data);
        },
        close: closeInput,
        abort: closeInput,
      }),
      exited: exit.promise,
      get gone() {
        return !!status;
      },
      groupAlive: () => !status,
      status: () => status,
      stderr: () => tail.toString(),
      closeInput,
      signal: (sig) => finish('signal: ' + sig),
      stop() {
        closeInput();
        return exit.promise;
      },
    };
    this.active.add(proc);
    const io: ScriptIO = {
      input,
      out: (line) => output?.enqueue(Buffer.from(line + '\n')),
      error: (text) => tail.write(Buffer.from(text)),
    };
    void this.play(io, argv, opts.env, pid).then(
      (code) => finish('exit status ' + code),
      (error) => {
        io.error(String(error));
        finish('exit status 1');
      },
    );
    return proc;
  }

  override get size() {
    return this.active.size;
  }
  override signal(sig: NodeJS.Signals, pid?: number) {
    for (const p of this.active) if (pid === undefined || pid === p.pid) p.signal(sig);
  }
  override async close() {
    this.signal('SIGKILL');
    await super.close();
  }
}
