import { expect, test } from 'bun:test';
import { createMemoryTransportPair } from '../memory';
import { Multiplexer } from '../mux';
import { HublinkStreamPort } from '../streamport';
import { channelClient, serveHublinkChannel } from './channel';
import { ABNORMAL, ACK_BYTES, TOO_BIG, type ChannelHead } from './wire';

const head: ChannelHead = { url: 'https://app.localhost/ws', headers: [] };

function pair() {
  const { client, server, link } = createMemoryTransportPair({ manualDelivery: true });
  let hub!: HublinkStreamPort;
  const responder = new Multiplexer(server, {
    role: 'responder',
    onStream: (stream) => (hub = new HublinkStreamPort('server', stream)),
  });
  const caller = new Multiplexer(client, { role: 'initiator' });
  const page = new HublinkStreamPort('client', caller.openStream({ kind: 'channel' }));
  const flush = () => link.flushAll();
  flush();
  const retired = () => {
    flush();
    for (const mux of [caller, responder]) expect(mux.stats()).toMatchObject({ openStreams: 0, sessionRecvBytes: 0 });
  };
  return { page, hub, caller, flush, retired };
}

test('a late listener receives queued messages before FIN, while a local close releases a paused queue', async () => {
  for (const paused of [false, true]) {
    const { page, hub, caller, flush, retired } = pair();
    const events: unknown[] = [];
    const listen = () =>
      page.listen(
        (m) => events.push(m),
        () => events.push('closed'),
      );
    if (paused) {
      listen();
      page.pause();
    }
    const data = { t: 'chunk', data: new Uint8Array([1]) };
    const credit = { t: 'credit', n: 1 };
    hub.post(data);
    hub.post(credit);
    hub.close();
    flush();
    if (paused) {
      expect(events).toEqual([credit]);
      expect(caller.stats().sessionRecvBytes).toBe(1);
      page.close();
    } else listen();
    await Promise.resolve();
    expect(events).toEqual(paused ? [credit, 'closed'] : [data, credit, 'closed']);
    retired();
  }
});

test('losing the peer or session while routing retires the request before a late upgrade', async () => {
  for (const sessionEnds of [false, true]) {
    const { page, hub, flush, retired } = pair();
    const stop = new AbortController();
    const gate = Promise.withResolvers<void>();
    const events: unknown[] = [];
    page.listen(
      (m) => events.push(m),
      () => {},
    );
    const serving = serveHublinkChannel(
      hub,
      head,
      async (req, upgrade) => {
        req.signal.addEventListener('abort', () => events.push('aborted'));
        await gate.promise;
        if (sessionEnds) return new Response(new ReadableStream({ cancel: () => void events.push('body cancelled') }));
        return upgrade(() => {
          events.push('upgraded');
          return { message() {} };
        });
      },
      { sessionSignal: stop.signal, onDone: () => events.push('released') },
    );
    if (sessionEnds) stop.abort();
    else page.cancel('gone');
    flush();
    const expected: unknown[] = ['aborted', 'released'];
    if (sessionEnds) expected.push({ t: 'close', code: ABNORMAL, reason: 'session closed' });
    expect(events).toEqual(expected);
    gate.resolve();
    await serving;
    stop.abort();
    retired();
    if (sessionEnds) expected.push('body cancelled');
    expect(events).toEqual(expected);
  }
});

test('a failed immediate ACK ends the client before its message callback', () => {
  const { page, hub, retired } = pair();
  const events: unknown[] = [];
  page.post = () => {
    throw new Error('port unavailable');
  };
  channelClient(page, { message: () => events.push('message'), close: (code) => events.push(code) });
  hub.post({ t: 'open', protocol: '' });
  hub.post(new Uint8Array(ACK_BYTES));
  retired();
  expect(events).toEqual([ABNORMAL]);
});

test('a synchronous initial snapshot reaches the page after open, even if the viewer is already gone', async () => {
  for (const gone of [false, true]) {
    const { hub, page, flush, retired } = pair();
    const seen: unknown[] = [];
    const client = channelClient(page, {
      open: () => seen.push('open'),
      message: (m) => seen.push(m),
      close: (code) => seen.push(code),
    });
    await serveHublinkChannel(hub, head, async (_, upgrade) =>
      upgrade((ch) => {
        ch.send(gone ? 'gone' : 'snapshot');
        if (gone) ch.close();
        else ch.send('role');
        return { message() {} };
      }),
    );
    flush();
    if (!gone) client.close();
    retired();
    expect(seen).toEqual(gone ? ['open', 'gone', 1000] : ['open', 'snapshot', 'role', 1000]);
  }
});

test('closing inside the opener sends no open and retires its handlers once before late ACKs', async () => {
  const { hub, page, flush, retired } = pair();
  const frames: unknown[] = [];
  const events: unknown[] = [];
  page.listen(
    (m) => frames.push(m),
    () => {},
  );
  await serveHublinkChannel(
    hub,
    head,
    async (_, upgrade) =>
      upgrade((ch) => {
        ch.close(4001, 'ended');
        return {
          message: (m) => events.push(m),
          drain: () => events.push('drain'),
          close: (code, reason) => events.push([code, reason]),
        };
      }),
    { onDone: () => events.push('released') },
  );
  page.post({ t: 'ack', n: 1 });
  page.post('late');
  flush();
  page.close();
  retired();
  expect(frames).toEqual([{ t: 'close', code: 4001, reason: 'ended' }]);
  expect(events).toEqual(['released', [4001, 'ended']]);
});

test('the pending upgrade counts UTF-8 bytes and delivers only the prefix that fits', async () => {
  const { hub, page, flush, retired } = pair();
  const events: unknown[] = [];
  channelClient(page, { message() {}, open: () => events.push('open'), close: (code) => events.push(code) });
  const serving = serveHublinkChannel(
    hub,
    head,
    async (_, upgrade) =>
      upgrade(() => ({
        message: (m) => events.push(m),
      })),
    { maxMessage: 4 },
  );
  page.post('界');
  page.post('é');
  page.post('x');
  flush();
  await serving;
  retired();
  expect(events).toEqual(['界', 'open', TOO_BIG]);
});
