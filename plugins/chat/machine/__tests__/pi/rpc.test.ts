import { expect, test } from 'bun:test';
import { PiRpc, type Frame } from '../../pi/rpc.ts';

function pipes(max = 1024) {
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const sent: Frame[] = [],
    events: Frame[] = [];
  const stdout = new ReadableStream<Uint8Array>({
    start(c) {
      stream = c;
    },
  });
  const stdin = new WritableStream<Uint8Array>({
    write(b) {
      sent.push(JSON.parse(Buffer.from(b).toString('utf8')));
    },
  });
  const rpc = new PiRpc({ stdout, stdin }, (f) => events.push(f), max);
  const send = (f: Frame) => stream.enqueue(Buffer.from(JSON.stringify(f) + '\n'));
  return { stream, send, sent, events, rpc };
}

test('LF framing spans UTF-8 chunks, pairs by command and id and rejects extension prompts', async () => {
  const { rpc, stream, send, sent, events } = pipes();
  try {
    const ac = new AbortController();
    const first = rpc.call('get_state', {}, ac.signal);
    const second = rpc.call('abort', {}, ac.signal);
    send({ type: 'response', id: '1', command: 'abort', success: false });
    send({ type: 'extension_ui_request', id: '1', method: 'confirm' });
    send({ id: '2', jsonrpc: '2.0', method: 'unknown' });
    for (const b of Buffer.from('{"type":"message","text":"中文\u2028ok"}\r\n')) stream.enqueue(Uint8Array.of(b));
    stream.enqueue(
      Buffer.from(
        '{"type":"response","id":"2","command":"abort","success":true}\n{"type":"response","id":"1","command":"get_state","success":true,"data":{"ready":true}}\n',
      ),
    );
    expect(await first).toEqual({ ready: true });
    expect(await second).toBeUndefined();
    expect(events).toEqual([{ type: 'message', text: '中文\u2028ok' }]);
    expect(sent.slice(2)).toEqual([
      { type: 'extension_ui_response', id: '1', cancelled: true },
      { jsonrpc: '2.0', id: '2', error: { code: -32601, message: 'Method not found' } },
    ]);
  } finally {
    rpc.close();
  }
});

test('a failed prompt is sanitized, a cancelled call forgets its response, truncated frames never run', async () => {
  const { rpc, stream, send, events } = pipes();
  const ac = new AbortController();
  const cancelled = rpc.call('get_state', {}, ac.signal);
  ac.abort();
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
  send({ type: 'response', id: '1', command: 'get_state', success: true });
  const prompt = rpc.call('prompt', {}, new AbortController().signal);
  send({ type: 'response', id: '2', command: 'prompt', success: false, error: 'No API key found for the selected model. SECRET' });
  await expect(prompt).rejects.toMatchObject({ error: { code: 'auth_required', message: 'Pi RPC: auth_required' } });
  stream.enqueue(Buffer.from('{"type":"incomplete"}'));
  stream.close();
  expect((await rpc.closed).code).toBe('ended');
  expect(events).toEqual([]);
});

test('an oversized split frame closes the connection and rejects outstanding calls', async () => {
  const { rpc, stream } = pipes(32);
  const waiting = rpc.call('get_state', {}, new AbortController().signal);
  stream.enqueue(Buffer.alloc(32, 32));
  stream.enqueue(Buffer.from('x'));
  await expect(waiting).rejects.toMatchObject({ code: 'ended' });
  expect((await rpc.closed).code).toBe('too_large');
});
