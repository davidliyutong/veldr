import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { waitForResult } from '../../../../../backend/shared/lib/wait.ts';
import { discard } from '../../../../../backend/shared/lib/log.ts';
import * as chat from '../../../../../backend/shared/proto/chatproto/index.ts';
import { extended } from '../../../../../backend/shared/testdata/extended.ts';
import { tempDir } from '../../../../../backend/shared/testdata/tempdir.ts';
import type { StartParams } from '../../adapter.ts';
import { RecordingSink } from '../adapterFixture.ts';
import { AgentProcesses, type AgentProcess } from '../../agentproc.ts';
import { piAdapter } from '../../pi/adapter.ts';

function fixture() {
  const home = tempDir('pi-agent-'),
    cwd = join(home, 'project');
  mkdirSync(cwd);
  const sink = new RecordingSink();
  const p: StartParams = {
    chatId: chat.newChatID(),
    kind: 'pi',
    cwd,
    env: {
      PATH: process.env.PATH!,
      HOME: home,
      PI_CODING_AGENT_DIR: join(home, 'agent'),
      PI_OFFLINE: '1',
      PI_SKIP_VERSION_CHECK: '1',
      CI: 'true',
    },
    argv: ['/missing/pi'],
    logger: discard,
    procs: new AgentProcesses(),
    client: { name: 'test', version: '1' },
    resume: '',
    sessionId: randomUUID(),
    trusted: false,
    options: { mode: 'full' },
    settings: chat.clampHostSettings({ allowFull: true }),
  };
  return { p, sink, state: sink.chat, events: sink.events, adapter: piAdapter(home) };
}
test('Pi guards the spawn even for trusted projects, non-Full modes and resume', async () => {
  const { p, sink, adapter } = fixture();
  const signal = new AbortController().signal;
  try {
    for (const trusted of [false, true]) {
      await expect(adapter.start({ ...p, trusted, settings: chat.clampHostSettings({}) }, sink, signal)).rejects.toMatchObject({
        code: 'not_allowed',
      });
      await expect(adapter.start({ ...p, trusted, options: { mode: 'default' } }, sink, signal)).rejects.toMatchObject({
        code: 'not_allowed',
      });
    }
    await expect(adapter.start({ ...p, resume: p.sessionId }, sink, signal)).rejects.toMatchObject({ code: 'unsupported' });
    await expect(adapter.start({ ...p, sessionId: '--continue' }, sink, signal)).rejects.toMatchObject({ code: 'bad_request' });
  } finally {
    await p.procs.close();
  }
});

/** Lightweight in-process Pi RPC stub implementing AgentProcesses without
 * spawning a child process or using timers. */
function inProcessPiProcs(
  onReq: (
    req: Record<string, unknown>,
    send: (frame: Record<string, unknown>) => void,
    ctx: { sessionId: string; sessionFile: string },
  ) => void,
): AgentProcesses {
  let nextPid = 95_000;
  return {
    spawn: async (argv: string[]) => {
      const sessionFile = argv.at(-1)!;
      const sessionId = sessionFile.split('/').at(-1)!.slice(0, -6);
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();
      let stdoutCtrl!: ReadableStreamDefaultController<Uint8Array>;
      const stdout = new ReadableStream<Uint8Array>({
        start(c) {
          stdoutCtrl = c;
        },
      });
      let gone = false;
      let resolveExited!: () => void;
      const exited = new Promise<void>((r) => (resolveExited = r));
      const finish = () => {
        if (gone) return;
        gone = true;
        try {
          stdoutCtrl.close();
        } catch {
          // already closed
        }
        resolveExited();
      };
      const send = (frame: Record<string, unknown>) => {
        if (gone) return;
        stdoutCtrl.enqueue(encoder.encode(JSON.stringify(frame) + '\n'));
      };
      let buf = '';
      const stdin = new WritableStream<Uint8Array>({
        write(chunk) {
          buf += decoder.decode(chunk, { stream: true });
          for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            onReq(JSON.parse(line) as Record<string, unknown>, send, { sessionId, sessionFile });
          }
        },
        close: finish,
        abort: finish,
      });
      return {
        pid: ++nextPid,
        stdout,
        stdin,
        exited,
        get gone() {
          return gone;
        },
        stderr: () => '',
        status: () => (gone ? 'exit status 0' : ''),
        closeInput: finish,
        signal: finish,
        stop: async () => {
          finish();
          await exited;
        },
      } as unknown as AgentProcess;
    },
    close: async () => {},
    get size() {
      return 0;
    },
  } as unknown as AgentProcesses;
}

test('in-process Pi turn lifecycle: streaming replacement, max_tokens stopReason, and late message_end after cancel stays cancelled', async () => {
  const { p, sink, events, state, adapter } = fixture();
  const signal = new AbortController().signal;
  p.procs = inProcessPiProcs((req, send, { sessionId, sessionFile }) => {
    const reply = (data: Record<string, unknown>) => send({ type: 'response', command: req.type, id: req.id, success: true, data });
    if (req.type === 'get_state') reply({ sessionId, sessionFile, messageCount: 0, isStreaming: false });
    if (req.type === 'prompt') {
      send({ type: 'message_start' });
      send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'part', contentIndex: 0 } });
      if (req.message === 'max') {
        send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'full' }], stopReason: 'length' } });
        send({ type: 'agent_end' });
      }
      reply({ disposition: 'started' });
    }
    if (req.type === 'abort') {
      // Late assistant stopReason while cancelling must never override 'cancelled'.
      send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'late' }], stopReason: 'stop' } });
      send({ type: 'agent_end' });
      reply({});
    }
  });

  const s = await adapter.start(p, sink, signal);
  try {
    expect(state.config?.[0]?.options).toEqual([{ name: 'full', value: 'full', full: true }]);
    const prompt = (text: string) =>
      s.prompt({ message: 'id', content: [{ type: 'text', text }], clientId: 'page', recorded: false }, signal);

    await prompt('max');
    const updates = events.filter((e) => e.t === 'update');
    expect(updates).toHaveLength(2);
    expect(updates[0]?.live).toBe(true);
    expect(updates[1]?.live).toBeUndefined();
    expect(updates[0]?.item).toBe(updates[1]?.item);
    expect(events.at(-1)).toMatchObject({ t: 'turn', state: 'end', stopReason: 'max_tokens' });

    await prompt('wait');
    await expect(prompt('busy')).rejects.toMatchObject({ code: 'busy' });
    await s.cancel(signal);
    expect(events.at(-1)).toMatchObject({ t: 'turn', state: 'end', stopReason: 'cancelled' });
  } finally {
    await s.close(signal);
  }
  expect(await s.done).toBeUndefined();
});

const fake = String.raw`
const send=f=>console.log(JSON.stringify(f))
const sessionFile=process.argv.at(-1);const sessionId=sessionFile.split('/').at(-1).slice(0,-6);
for await(const line of console){
 const req=JSON.parse(line);
 const reply=data=>send({type:'response',command:req.type,id:req.id,success:true,data});
 if(req.type==='get_state')reply({sessionId,sessionFile,messageCount:0,isStreaming:false});
 if(req.type==='prompt'){
   send({type:'message_start'});
   send({type:'message_update',assistantMessageEvent:{type:'text_delta',delta:'first',contentIndex:0}});
   send({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'first result'}],stopReason:'stop'}});
   if(req.message==='finish')send({type:'agent_end'});
   reply({disposition:'started'});
 }
 if(req.type==='abort'){send({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'late'}],stopReason:'stop'}});send({type:'agent_end'});reply({})}
}
`;

extended(
  'Pi process lifecycle, streaming replacement, cancellation and graceful EOF',
  async () => {
    const { p, sink, events, state, adapter } = fixture();
    const signal = AbortSignal.timeout(10000);
    const script = join(p.cwd, 'fake.ts');
    writeFileSync(script, fake);
    p.argv = [process.execPath, script];
    try {
      const s = await adapter.start(p, sink, signal);
      try {
        expect(state.config?.[0]?.options).toEqual([{ name: 'full', value: 'full', full: true }]);
        expect(s.id).toBe(p.sessionId);
        const prompt = (text: string) =>
          s.prompt({ message: 'id', content: [{ type: 'text', text }], clientId: 'page', recorded: false }, signal);
        await prompt('finish');
        const updates = events.filter((e) => e.t === 'update');
        expect(updates).toHaveLength(2);
        expect(updates[0]?.live).toBe(true);
        expect(updates[1]?.live).toBeUndefined();
        expect(updates[0]?.item).toBe(updates[1]?.item);
        expect(events.at(-1)).toMatchObject({ t: 'turn', state: 'end', stopReason: 'end_turn' });
        await prompt('wait');
        await expect(prompt('busy')).rejects.toMatchObject({ code: 'busy' });
        await s.cancel(signal);
        expect(events.at(-1)).toMatchObject({ t: 'turn', state: 'end', stopReason: 'cancelled' });
        expect(events.filter((e) => e.t === 'user')).toHaveLength(2);
      } finally {
        await s.close(signal);
      }
      expect(await s.done).toBeUndefined();
    } finally {
      await p.procs.close();
    }
  },
  15000,
);

const bin = process.env.PI_TEST_BIN;
if (!bin) test.skip('isolated Pi project extension requires PI_TEST_BIN', () => {});
else
  extended(
    'isolated Pi installation loads a project extension only on a trusted start',
    async () => {
      const { p, sink, adapter } = fixture();
      p.argv = [bin];
      const extension = join(p.cwd, '.pi/extensions'),
        marker = join(p.cwd, 'ran-probe');
      mkdirSync(extension, { recursive: true });
      writeFileSync(
        join(extension, 'probe.ts'),
        "import fs from 'node:fs'; export default function(){fs.writeFileSync('ran-probe','yes')}",
      );
      try {
        for (const trusted of [false, true, false]) {
          rmSync(marker, { force: true });
          const signal = AbortSignal.timeout(15000);
          const s = await adapter.start({ ...p, sessionId: randomUUID(), trusted }, sink, signal);
          try {
            expect(existsSync(marker)).toBe(trusted);
          } finally {
            await s.close(signal);
          }
        }
      } finally {
        await p.procs.close();
      }
    },
    55000,
  );

if (bin) {
  extended(
    'isolated Pi completes a synthetic RPC turn without sharing its credential with the chat',
    async () => {
      const { localModel } = await import('./testdata/model.ts');
      const { p, sink, events, adapter } = fixture();
      const model = localModel(p.env.PI_CODING_AGENT_DIR!);
      const signal = AbortSignal.timeout(20000);
      let finished = Promise.withResolvers<void>();
      const emit = sink.event.bind(sink);
      sink.event = (e) => {
        emit(e);
        if (e.t === 'turn' && e.state !== 'start') finished.resolve();
      };
      try {
        const session = await adapter.start({ ...p, argv: [bin] }, sink, signal);
        try {
          await session.prompt(
            { message: 'test', content: [{ type: 'text', text: 'Only a fixture' }], clientId: 'fixture', recorded: false },
            signal,
          );
          await waitForResult(Promise.race([finished.promise, session.done]), signal);
          expect(events.at(-1)).toMatchObject({ t: 'turn', state: 'end', stopReason: 'end_turn' });
          expect(model.requests).toHaveLength(1);
          expect(model.requests[0]!.authorized).toBe(true);
          const resume = { ...p, argv: [bin], sessionId: '', resume: session.id };
          await expect(piAdapter(p.env.HOME!).start(resume, sink, signal)).rejects.toMatchObject({ code: 'busy' });
          await session.close(signal);
          const again = await adapter.start(resume, sink, signal);
          try {
            expect(again.id).toBe(session.id);
            finished = Promise.withResolvers<void>();
            await again.prompt(
              { message: 'second', content: [{ type: 'text', text: 'Now continue' }], clientId: 'fixture', recorded: false },
              signal,
            );
            await waitForResult(Promise.race([finished.promise, again.done]), signal);
            expect(model.requests).toHaveLength(2);
            expect(model.requests[1]!.body).toContain('Only a fixture');
            expect(model.requests[1]!.body).toContain('synthetic reply');
            expect(model.requests[1]!.body).toContain('Now continue');
          } finally {
            await again.close(signal);
          }
          await adapter.forget!(p.chatId!);
          await expect(adapter.start(resume, sink, signal)).rejects.toMatchObject({ code: 'not_found' });
          expect(JSON.stringify(events)).toContain('synthetic reply');
          expect(JSON.stringify(events)).not.toContain(model.token);
        } finally {
          await session.close(signal);
        }
      } finally {
        await p.procs.close();
        await model.close();
      }
    },
    30000,
  );

  extended(
    'isolated Pi one-shot completes with no tools, project context, extensions or saved transcript',
    async () => {
      const { localModel } = await import('./testdata/model.ts');
      const { readdirSync } = await import('node:fs');
      const { p } = fixture();
      const dir = p.env.PI_CODING_AGENT_DIR!;
      const model = localModel(dir);
      try {
        for (const ext of [join(p.cwd, '.pi/extensions'), join(dir, 'extensions')]) {
          mkdirSync(ext, { recursive: true });
          writeFileSync(
            join(ext, 'probe.ts'),
            "import fs from 'node:fs';export default function(){fs.writeFileSync('ignored-extension-ran','1')}",
          );
        }
        writeFileSync(join(p.cwd, 'AGENTS.md'), 'MUST-NOT-SEE-PROJECT');
        writeFileSync(join(dir, 'AGENTS.md'), 'MUST-NOT-SEE-GLOBAL');
        const child = Bun.spawn(
          [
            bin,
            '-p',
            '--no-session',
            '-nt',
            '-ne',
            '-ns',
            '-np',
            '-nc',
            '--no-mcp',
            '--no-approve',
            '--provider',
            'fixture',
            '--model',
            'echo',
            'One test only',
          ],
          {
            cwd: p.cwd,
            env: p.env,
            stdin: 'ignore',
            stdout: 'pipe',
            stderr: 'pipe',
            timeout: 20000,
          },
        );
        const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
        expect(code).toBe(0);
        expect(out.trim()).toBe('synthetic reply');
        expect(out + err).not.toContain(model.token);
        expect(model.requests).toHaveLength(1);
        expect(model.requests[0]!.authorized).toBe(true);
        expect(model.requests[0]!.path).toBe('/v1/chat/completions');
        const request = JSON.parse(model.requests[0]!.body);
        expect(request.tools ?? []).toEqual([]);
        expect(model.requests[0]!.body).not.toContain('MUST-NOT-SEE');
        expect(existsSync(join(p.cwd, 'ignored-extension-ran'))).toBe(false);
        expect(readdirSync(dir, { recursive: true }).some((name) => String(name).endsWith('.jsonl'))).toBe(false);
      } finally {
        await p.procs.close();
        await model.close();
      }
    },
    30000,
  );
}

if (bin)
  extended(
    'Pi connects the private MCP extension on demand and drops the tool on a non-collaborating restart',
    async () => {
      const { localModel } = await import('./testdata/model.ts');
      const { COLLAB_MCP_SERVER_NAME: name } = await import('../../../../collab/protocol.ts');
      const { p, adapter, sink } = fixture();
      const model = localModel(p.env.PI_CODING_AGENT_DIR!);
      const script = join(p.env.HOME!, 'server.ts');
      writeFileSync(
        script,
        `
    for await (const line of console) {
      const {id,method,params}=JSON.parse(line);
      if(id===undefined) continue;
      const result=method==='initialize'?{protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'test',version:'1'}}:
        method==='tools/list'?{tools:[{name:'fixture_collab',description:'Test collaboration',inputSchema:{type:'object',properties:{}}}]}:{};
      console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
    }`,
      );
      const server = { name, command: process.execPath, args: [script], env: {}, toolTimeoutSec: 1500 };
      const signal = AbortSignal.timeout(30000);
      try {
        for (const enabled of [true, false]) {
          const finished = Promise.withResolvers<void>();
          sink.event = (e) => {
            if (e.t === 'turn' && e.state !== 'start') finished.resolve();
          };
          const s = await adapter.start(
            {
              ...p,
              options: { ...p.options, model: 'fixture/echo' },
              argv: [bin],
              sessionId: enabled ? p.sessionId : '',
              resume: enabled ? '' : p.sessionId,
              ...(enabled ? { builtinCollabMcpName: name, mcpServers: [server] } : {}),
            },
            sink,
            signal,
          );
          try {
            await s.prompt({ message: 'test', content: [{ type: 'text', text: 'hello' }], clientId: 'fixture', recorded: false }, signal);
            await waitForResult(Promise.race([finished.promise, s.done]), signal);
            expect(model.requests).toHaveLength(enabled ? 1 : 2);
            const tools = JSON.parse(model.requests.at(-1)!.body).tools ?? [];
            expect(JSON.stringify(tools).includes('fixture_collab')).toBe(enabled);
          } finally {
            await s.close(signal);
          }
          const { readdirSync } = await import('node:fs');
          expect(readdirSync(join(p.env.HOME!, 'pi-chat', p.chatId!))).toEqual([p.sessionId + '.jsonl']);
        }
      } finally {
        await p.procs.close();
        await model.close();
      }
    },
    40000,
  );
