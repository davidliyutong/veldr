import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { connect, createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex, PassThrough } from 'node:stream';
import { after, test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { matchProxyRule, proxyPattern, type ProxyRule } from '@workspace/desktop-contract';
import { BrowserProxy, dialThroughNode, pacScript, type BrowserProxyOptions, type ProxyConfig } from './browser/proxy';
import { SocksTunnel } from './browser/socksTunnel';

const cleanups: Array<() => void> = [];
after(() => cleanups.reverse().forEach((c) => c()));

const rule = (pattern: string, machine = 'm1', o: Partial<ProxyRule> = {}): ProxyRule => ({
  pattern: proxyPattern(pattern)!,
  hubId: 'local',
  machine,
  enabled: true,
  ...o,
});

test('a pattern is stored as a URL writes its host, and nothing that means this computer is one', () => {
  const stored: Record<string, string> = {
    ' GitLab.Corp.com. ': 'gitlab.corp.com',
    '*.Corp.com': '*.corp.com',
    'bücher.example': 'xn--bcher-kva.example',
    '10.0.0.5': '10.0.0.5',
    'FD00::0:5': 'fd00::5',
    '[fd00::5]': 'fd00::5',
    '10.1.2.3/8': '10.0.0.0/8',
    'fd00:1::9/32': 'fd00:1::/32',
    '0.0.0.0/0': '0.0.0.0/0',
  };
  for (const [typed, want] of Object.entries(stored)) assert.equal(proxyPattern(typed), want, typed);
  for (const bad of [
    '',
    '*',
    '*.',
    'a b',
    'https://x.com',
    'x.com/path',
    'x.com:80',
    'a*.com',
    '*.10.0.0.1',
    '10.0.0.0/33',
    'x.com/8',
    'localhost',
    'app.localhost',
    '*.localhost',
    '127.0.0.1',
    '127.9.0.0/16',
    '169.254.1.1',
    '0.0.0.0',
    '::1',
    'fe80::1',
    '2130706433',
    'ü.'.repeat(90) + 'com',
    `${'a'.repeat(63)}.`.repeat(4) + 'com',
  ])
    assert.equal(proxyPattern(bad), undefined, bad);
});

test('the PAC script chooses as the rules do: exact host, longest domain, longest range', () => {
  const rules = [
    rule('10.0.0.0/8', 'wide'),
    rule('10.1.0.0/16', 'narrow'),
    rule('10.1.2.3', 'exact-ip'),
    rule('*.corp.com', 'corp'),
    rule('*.dev.corp.com', 'dev'),
    rule('git.dev.corp.com', 'git'),
    rule('off.example', 'off', { enabled: false }),
    rule('fd00::/8', 'six'),
    rule('0.0.0.0/0', 'any4'),
    rule('constructor', 'word'),
  ];
  const context = createContext({});
  runInContext(
    pacScript(
      rules,
      rules.map((r) => r.machine),
      { http: 'system-http', https: 'system-https' },
    ),
    context,
  );
  const pac = (host: string, scheme = 'https') =>
    runInContext(`FindProxyForURL(${JSON.stringify(`${scheme}://${host}/`)},${JSON.stringify(host)})`, context) as string;
  const expected: Record<string, string | undefined> = {
    '10.9.9.9': 'wide',
    '10.1.9.9': 'narrow',
    '10.1.2.3': 'exact-ip',
    '8.8.8.8': 'any4',
    'corp.com': 'corp',
    'a.corp.com': 'corp',
    'a.corp.com.': 'corp',
    'dev.corp.com': 'dev',
    'x.dev.corp.com': 'dev',
    'git.dev.corp.com': 'git',
    'notcorp.com': undefined,
    'off.example': undefined,
    'fd00::5': 'six',
    'fdff:1:2:3:4:5:6:7': 'six',
    '2001:db8::1': undefined,
    constructor: 'word',
    tostring: undefined,
    'example.com': undefined,
  };
  for (const [host, want] of Object.entries(expected)) {
    assert.equal(matchProxyRule(rules, host)?.machine, want, host);
    assert.equal(pac(host), want ?? 'system-https', host);
  }
  for (const own of ['localhost', 'app.localhost', '127.0.0.1', '169.254.1.1', '::1', 'fe80::1']) {
    assert.equal(matchProxyRule(rules, own), undefined, own);
    assert.equal(pac(own), 'DIRECT', own);
  }
  assert.equal(pac('example.com', 'ws'), 'system-http');
});

/** What a SOCKS5 client gets for host: the reply's code, and the socket. */
async function socks(port: number, host: string, extra = '') {
  const s = connect({ host: '127.0.0.1', port, allowHalfOpen: true });
  s.on('error', () => {});
  await once(s, 'connect');
  const name = Buffer.from(host);
  // In one write, split inside the request: the handshake is a stream.
  s.write(Buffer.from([5, 1, 0, 5, 1, 0, 3, name.length]));
  s.write(Buffer.concat([name, Buffer.from([0, 80]), Buffer.from(extra)]));
  let got = Buffer.alloc(0);
  while (got.length < 12) {
    const [chunk] = (await Promise.race([once(s, 'data'), once(s, 'close').then(() => [undefined])])) as [Buffer | undefined];
    if (!chunk) break;
    got = Buffer.concat([got, chunk]);
  }
  return { reply: got[3], socket: s, rest: got.subarray(12) };
}

test('the listener carries allowed hosts, refuses others before dialing, and ends what a rule no longer allows', async () => {
  let allowed = ['svc.corp'];
  const dialed: string[] = [];
  const t = await SocksTunnel.listen({
    allowed: (h) => allowed.includes(h),
    dial: async (host, port) => {
      dialed.push(`${host}:${port}`);
      return new PassThrough();
    },
  });
  cleanups.push(() => t.close());
  assert.equal((await socks(t.port, 'other.corp')).reply, 2);
  assert.deepEqual(dialed, []);
  const ok = await socks(t.port, 'SVC.corp', 'early');
  assert.equal(ok.reply, 0);
  const echoed = ok.rest.length ? ok.rest : ((await once(ok.socket, 'data')) as [Buffer])[0];
  assert.equal(echoed.toString(), 'early');
  assert.deepEqual(dialed, ['svc.corp:80']);
  allowed = [];
  const closed = once(ok.socket, 'close');
  ok.socket.resume();
  t.recheck();
  ok.socket.end();
  await closed;
});

test('a node that cannot connect is a failed reply, and a closed listener refuses', async () => {
  const t = await SocksTunnel.listen({ allowed: () => true, dial: () => Promise.reject(new Error('offline')) });
  assert.equal((await socks(t.port, 'svc.corp')).reply, 1);
  t.close();
  const s = connect({ host: '127.0.0.1', port: t.port });
  const [e] = (await once(s, 'error')) as [NodeJS.ErrnoException];
  assert.equal(e.code, 'ECONNREFUSED');
});

test('a dial opens the channel of its machine, and fails with what the hub says', async () => {
  const signal = new AbortController().signal;
  const paths: string[] = [];
  const sent: unknown[] = [];
  const stream = await dialThroughNode(
    (hubId, path, on) => {
      paths.push(`${hubId} ${path}`);
      setImmediate(() => on.open?.());
      return { send: (d) => void sent.push(d), close() {} };
    },
    { hubId: 'h1', machine: 'a/b' },
    'fd00::5',
    443,
    signal,
  );
  stream.end('hi');
  await once(stream, 'finish');
  assert.deepEqual(paths, ['h1 /api/m/a%2Fb/p/browser/connect?host=fd00%3A%3A5&port=443']);
  assert.deepEqual(sent.map(String), ['hi', '.']);
  const refused = dialThroughNode(
    (_h, _p, on) => {
      setImmediate(() => on.close?.(1006, 'refused 400 refused'));
      return { send() {}, close() {} };
    },
    { hubId: 'h1', machine: 'm' },
    'x',
    80,
    signal,
  );
  await assert.rejects(refused, /refused 400 refused/);
});

function proxy(o: Partial<BrowserProxyOptions> = {}) {
  const logs: string[] = [];
  const p = new BrowserProxy({
    open: () => Promise.reject(new Error('offline')),
    systemProxy: async () => 'PROXY corp:3128',
    log: (m) => logs.push(m),
    ...o,
  });
  cleanups.push(() => p.close());
  const configs: ProxyConfig[] = [];
  const session = { setProxy: async (c: ProxyConfig) => void configs.push(c) };
  const script = () => {
    const c = configs.at(-1)!;
    return c.mode === 'pac_script' ? Buffer.from(c.pacScript.split(',')[1]!, 'base64').toString() : c.mode;
  };
  return { p, session, configs, script, logs };
}

test('sessions keep the system configuration until a rule is enabled, and return to it', async () => {
  const { p, session, configs, script } = proxy();
  p.attach(session);
  assert.equal(p.ready(session), undefined);
  assert.deepEqual(configs, []);
  assert.deepEqual(p.set('local', { pattern: '*.corp.com', machine: 'm1', enabled: true }), { ok: true });
  await p.ready(session);
  assert.match(script(), /SOCKS5 127\.0\.0\.1:\d+"\]/);
  assert.match(script(), /PROXY corp:3128/);
  assert.doesNotMatch(script(), /SOCKS5[^"]*DIRECT/);
  p.enable('*.corp.com', false);
  await p.ready(session);
  assert.deepEqual(configs.at(-1), { mode: 'system' });
});

test('a change is told only once the sessions have its routes', async () => {
  const order: string[] = [];
  const applied = Promise.withResolvers<void>();
  const { p } = proxy({ onChange: () => order.push('told') });
  p.attach({
    setProxy: async () => {
      await applied.promise;
      order.push('routed');
    },
  });
  p.set('local', { pattern: 'a.com', machine: 'm1', enabled: true });
  const settled = p.settled();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, []);
  applied.resolve();
  await settled;
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, ['routed', 'told']);
});

test('a change that arrives while the routes are applied is waited for too', async () => {
  const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let applied = 0;
  const { p } = proxy();
  const session = { setProxy: () => gates[applied++]!.promise };
  p.attach(session);
  p.set('local', { pattern: 'a.com', machine: 'm1', enabled: true });
  let done = '';
  void p.ready(session)!.then(() => (done += 'ready '));
  void p.settled().then((ok) => (done += `settled ${ok}`));
  while (applied < 1) await new Promise((r) => setImmediate(r));
  p.set('local', { pattern: 'b.com', machine: 'm1', enabled: true });
  gates[0]!.resolve();
  while (applied < 2) await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(done, '');
  gates[1]!.resolve();
  await p.settled();
  await new Promise((r) => setImmediate(r));
  assert.match(done, /ready/);
  assert.match(done, /settled true/);
});

test('routes a session did not take are reported, and tried again by the next load', async () => {
  let failures = 1;
  const { p, logs } = proxy();
  const session = {
    setProxy: async () => {
      if (failures-- > 0) throw new Error('no');
    },
  };
  p.attach(session);
  p.set('local', { pattern: 'a.com', machine: 'm1', enabled: true });
  assert.equal(await p.settled(), false);
  assert.equal(logs.length, 1);
  await p.ready(session);
  assert.equal(await p.settled(), true);
  failures = 2;
  p.enable('a.com', false);
  await assert.rejects(p.ready(session)!, /no/);
  assert.equal(await p.settled(), false);
});

test('a change tells which hosts take another route', async () => {
  const told = Promise.withResolvers<(host: string) => boolean>();
  const { p } = proxy({ onChange: (moved) => told.resolve(moved) });
  p.set('local', { pattern: '*.corp.com', machine: 'm1', enabled: true });
  const moved = await told.promise;
  assert.deepEqual(['git.corp.com', 'corp.com', 'example.com', 'localhost'].map(moved), [true, true, false, false]);
});

test('one rule per pattern; editing keeps its place, and an unpaired hub takes its rules along', () => {
  const { p } = proxy();
  const patterns = () => p.list().map((r) => `${r.pattern} ${r.hubId}/${r.machine}`);
  p.set('local', { pattern: 'a.com', machine: 'm1', enabled: false });
  p.set('hub2', { pattern: 'b.com', machine: 'm1', enabled: false });
  p.set('local', { pattern: 'A.com', machine: 'm2', enabled: false });
  assert.deepEqual(patterns(), ['a.com local/m2', 'b.com hub2/m1']);
  p.set('local', { pattern: 'c.com', machine: 'm2', enabled: false, replaces: 'a.com' });
  assert.deepEqual(patterns(), ['c.com local/m2', 'b.com hub2/m1']);
  assert.deepEqual(p.set('local', { pattern: 'localhost', machine: 'm', enabled: true }), { ok: false, error: 'invalid_pattern' });
  assert.deepEqual(p.remove('nope.com'), { ok: false, error: 'not_found' });
  p.forgetHub('hub2');
  assert.deepEqual(patterns(), ['c.com local/m2']);
});

test('the rules are kept in a private file, a hand edit is not lost, and a broken file is left alone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'proxy-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'browser-proxy.json');
  const first = proxy({ path });
  assert.equal(existsSync(path), false);
  first.p.set('local', { pattern: 'a.com', machine: 'm1', enabled: true });
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
  const again = proxy({ path });
  again.p.attach(again.session);
  await again.p.ready(again.session);
  assert.match(again.script(), /SOCKS5/);
  const doc = JSON.parse(readFileSync(path, 'utf8')) as { rules: ProxyRule[] };
  doc.rules.push(rule('b.com'));
  writeFileSync(path, JSON.stringify(doc));
  first.p.set('local', { pattern: 'c.com', machine: 'm1', enabled: true });
  assert.deepEqual(
    first.p.list().map((r) => r.pattern),
    ['a.com', 'b.com', 'c.com'],
  );
  writeFileSync(path, '{broken');
  assert.deepEqual(first.p.remove('a.com'), { ok: false, error: 'save' });
  assert.equal(readFileSync(path, 'utf8'), '{broken');
  assert.equal(proxy({ path }).logs.length, 1);
});

test('a page reaches a service through the routes end to end, half-closed', async () => {
  const srv = createServer({ allowHalfOpen: true }, (c) => {
    let q = '';
    c.on('data', (d) => (q += d)).on('end', () => c.end(`got ${q}`));
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  cleanups.push(() => srv.close());
  const t = await SocksTunnel.listen({
    allowed: () => true,
    dial: async () => {
      const c: Duplex = connect({ host: '127.0.0.1', port: (srv.address() as AddressInfo).port, allowHalfOpen: true });
      await once(c, 'connect');
      return c;
    },
  });
  cleanups.push(() => t.close());
  const { socket, reply } = await socks(t.port, 'svc.corp');
  assert.equal(reply, 0);
  let text = '';
  socket.on('data', (d) => (text += d));
  socket.end('ask');
  await once(socket, 'end');
  assert.equal(text, 'got ask');
});
