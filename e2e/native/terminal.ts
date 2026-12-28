// Isolated installed core and one noninteractive shell. A passive observer
// never returns credit. A second viewer must still see the tail before exit.
import { replace } from './workspace.ts';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { smokeDesktop, type DesktopProbe } from '../../backend/scripts/desktop-smoke.ts';
import { TermConnection, type Socket, type StreamHandler } from '../../packages/terminal/src/connection.ts';

export const check: DesktopProbe = async (home, _http, signal, connect, core) => {
  const file = join(home, 'fixture');
  const payload = 'z'.repeat((256 << 10) + 113);
  writeFileSync(file, payload);
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
  const failed = Promise.withResolvers<never>();
  timeout.addEventListener('abort', () => failed.reject(Error('terminal timed out')), { once: true });
  const disconnect = Promise.withResolvers<{ code: number; reason: string }>();
  let ready = Promise.withResolvers<void>();
  const term = new TermConnection(() => {
    const socket: Socket = {
      binaryType: 'arraybuffer',
      onopen: null,
      onmessage: null,
      onclose: null,
      send: (data) => channel.send(data),
      close: () => channel.close(),
    };
    const channel = connect('/api/v1/term', {
      open: () => socket.onopen?.(),
      message: (data) => socket.onmessage?.({ data }),
      close(code, reason) {
        disconnect.resolve({ code, reason });
        socket.onclose?.();
      },
    });
    return socket;
  });
  term.onMessage = (msg) => {
    if (msg.t === 'backend' && msg.state === 'ready' && msg.m === 'local') ready.resolve();
  };
  const run = async () => {
    term.subscribe('local');
    term.start();
    await ready.promise;
    const { address } = await term.call('local', 'terminal.run', {
      argv: ['/bin/sh', '-c', 'printf "READY\\n"; read line; stty size; cat "$1"; printf "\\nTAIL-%s\\n" "$line"; exit 23', 'probe', file],
      cwd: home,
    });
    assert.ok(typeof address === 'string' && address);
    const target = { machine: 'local', terminal: address, cols: 80, rows: 24 };
    const observe = () => term.attach({ ...target, observe: true }, { output() {}, closed() {} });
    const input = (id: number, line: string) => term.write(id, Buffer.from(line + '\n'));
    const attach = async () => {
      const prompt = Promise.withResolvers<void>();
      const exit = Promise.withResolvers<{ reason: string; code?: number }>();
      let text = '',
        id = 0,
        early = 0;
      const handler: StreamHandler = {
        output(data) {
          text += Buffer.from(data).toString('utf8');
          if (id) term.ack(id, data.byteLength);
          else early += data.byteLength;
          if (text.includes('READY')) prompt.resolve();
        },
        closed(reason, code) {
          exit.resolve({ reason, code });
        },
      };
      id = await term.attach(target, handler);
      if (early) term.ack(id, early);
      return { id, prompt: prompt.promise, exit: exit.promise, text: () => text };
    };

    input(await observe(), 'forbidden');
    let view = await attach();
    await view.prompt;
    if (process.argv.includes('--replace')) {
      // The real client retries and subscribes again. Only the pane's
      // attachment is new. No program or pending call may be replayed.
      ready = Promise.withResolvers<void>();
      const [, close, old] = await Promise.all([replace(core), disconnect.promise, view.exit]);
      assert.deepEqual(close, { code: 1012, reason: 'workspace_restarting' });
      assert.equal(old.reason, 'disconnected');
      await ready.promise;
      view = await attach();
      term.focus(view.id, true);
      term.resize(view.id, 93, 29);
      await term.call('local', 'terminal.get', { terminal: address });
      const extra = await observe();
      assert.ok(extra > view.id);
      term.detach(extra);
    }
    input(view.id, 'accepted');
    const { code } = await view.exit;
    const text = view.text();
    if (process.argv.includes('--replace')) assert.ok(text.includes('29 93'), 'resize lost: ' + text.slice(0, 150));
    assert.ok(text.includes(payload), 'partial terminal output');
    assert.ok(text.includes('TAIL-accepted'), 'lost exit tail or observer input accepted');
    assert.equal(code, 23);
    console.log(JSON.stringify({ viewer: true, observe: true, tail: true, exit: code, bytes: payload.length }));
    const { traffic } = await core.report();
    assert.equal(traffic.workspaceBinary, 0);
    assert.equal(traffic.viewerInput, 9);
    assert.ok(traffic.viewerOutput! >= payload.length);
    console.log(JSON.stringify(traffic));
  };
  try {
    await Promise.race([run(), failed.promise]);
  } finally {
    term.close();
  }
};
if (import.meta.main) {
  if (!process.argv[2]) throw Error('missing core');
  await smokeDesktop(process.argv[2], undefined, check);
}
