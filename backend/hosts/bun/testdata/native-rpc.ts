// Bun side of the installed service protocol test in host/src/hub/rpc.rs.
// Send one input of every declared method and tagged operation through
// RpcPeer. Rust parses them with the same decoder used by the service.
import assert from 'node:assert/strict';
import type { HostControl, WorkspaceControl } from '#shared/host/network.ts';
import type { DeviceService } from '#shared/host/devices.ts';
import type { Storage } from '#shared/store/service.ts';
import { RpcPeer, type Method } from '../../../../packages/services/src/rpc.ts';
import { pipePort } from '../../common/extension-pipe.ts';

type API = HostControl & Storage & DeviceService;
type Examples<T> = [T] extends [{ op: infer K extends string }] ? { [P in K]: T & { op: P } } : { default: T };
const config = {
  listeners: [1],
  relay: true,
  localPairing: false,
  networkPairing: false,
  maxSessions: 8,
  maxPairingSessions: 1,
  maxHandshakesPerRemote: 2,
  replaceConfirmMs: 5000,
  graceMs: 1000,
  probeIntervalMs: 30000,
  probeTimeoutMs: 10000,
  probeMisses: 2,
  hello: { proto: { min: 1, max: 1 }, api: { min: 1, max: 1 }, build: 'probe', caps: [] },
  maxStreamRecvBytes: 1 << 20,
  maxSessionRecvBytes: 4 << 20,
  maxSessionReassemblyBytes: 2 << 20,
  maxConcurrentStreams: 256,
};
const target = { session: 1, stream: 2 };
const connection = 1;
const binding = { plugin: 'test', generation: 1, seq: 2 };
const examples = {
  loopback: {
    bind: { op: 'bind', binding, port: 0, limit: 3 },
    resolve: { op: 'resolve', listener: 1, ticket: 1, channel: 2 },
    close: { op: 'close', listener: 1 },
  },
  catalog: {
    register: {
      op: 'register',
      binding,
      endpoints: [
        { kind: 'route', method: 'GET', path: '/a' },
        { kind: 'agent', name: 'activate' },
        { kind: 'event', name: 'data' },
        { kind: 'forward' },
      ],
    },
    withdraw: { op: 'withdraw', binding },
    grant: { op: 'grant', binding, ...target, endpoint: { kind: 'forward' } },
    dispatch: { op: 'dispatch', binding, endpoint: { kind: 'event', name: 'data' } },
  },
  claim: { default: { instance: 'dev', files: ['lock'], database: 'hub-test.db', host: 'test' } },
  ready: { default: null },
  stdout: { default: null },
  net: {
    desktop: { op: 'desktop', maxMessage: 1 << 20 },
    socket: { op: 'socket', listener: 1, path: 'client.sock', limit: 64 },
    wss: {
      op: 'wss',
      listener: 2,
      host: '127.0.0.1',
      port: 0,
      key: '',
      cert: '',
      path: '/',
      maxConnections: 16,
      limits: { maxMessage: 65535, high: 32768, low: 4096, timeoutMs: 1500 },
    },
    stop: { op: 'stop', listener: 1 },
    configure: { op: 'configure', config },
    message: { op: 'message', session: 1 },
    ping: { op: 'ping', session: 1, timeoutMs: 500 },
    goaway: { op: 'goaway', session: 1, code: 0, reason: 'done', graceMs: 10 },
    close: { op: 'close', session: 1, reason: 'done' },
    attach: { op: 'attach', ...target, discard: false },
    end: { op: 'end', ...target },
    cancel: { op: 'cancel', ...target, code: 1, reason: 'done' },
    pause: { op: 'pause', ...target, bypass: true },
    resume: { op: 'resume', ...target },
    send: { op: 'send', ...target, fin: false, aux: 1 },
  },
  rtc: {
    publish: { op: 'publish' },
    start: { op: 'start', options: { role: 'answerer' } },
    wait: { op: 'wait', session: 1 },
    event: { op: 'event', session: 1 },
    answer: { op: 'answer', session: 1 },
    close: { op: 'close', session: 1, reason: 'done' },
    remote: { op: 'remote', session: 1, description: { type: 'offer', sdp: '' } },
    ice: { op: 'ice', session: 1, candidate: { candidate: '', sdpMlineIndex: 3 } },
  },
  machine: {
    start: { op: 'start', machine: 1, identity: 'probe', executable: '/bin/echo', args: [], env: {} },
    identity: { op: 'identity', machine: 1 },
    close: { op: 'close', machine: 1 },
    open: { op: 'open', machine: 1 },
    accept: { op: 'accept', machine: 1 },
    adopt: { op: 'adopt', machine: 1, identity: 'probe' },
    dial: { op: 'dial', machine: 1, identity: 'probe', addr: '127.0.0.1:1', peerSpkiSha256: '', token: '', timeoutMs: 50 },
    ping: { op: 'ping', machine: 1, timeoutMs: 10 },
    line: { op: 'line', channel: 1, max: 256 },
    read: { op: 'read', channel: 1 },
    write: { op: 'write', channel: 1 },
    finish: { op: 'finish', channel: 1 },
    reset: { op: 'reset', channel: 1 },
    upload: { op: 'upload', ...target, channel: 1, limit: 4096, declared: 0, leased: true },
    download: { op: 'download', ...target, channel: 1, length: 0 },
    forward: { op: 'forward', ...target, channel: 1 },
    copy: { op: 'copy', channel: 1, destination: 2, length: 3, limit: 1024 },
    attachView: { op: 'attachView', ...target, viewer: 3, channel: 4, grant: { parent: 1, source: 1, observe: false, automatic: true } },
    controlView: { op: 'controlView', view: 1, action: { kind: 'resize', cols: 80, rows: 24 } },
  },
  devices: {
    prepare: { op: 'prepare' },
    list: { op: 'list' },
    register: {
      op: 'register',
      pubkey: 'f'.repeat(64),
      user: 'owner',
      name: 'test',
      deviceClass: 'desktop',
      now: 1,
      consumePendingForPubkey: true,
    },
    revoke: { op: 'revoke', id: 'test' },
    setPush: { op: 'setPush', id: 'test', enabled: false },
    touch: { op: 'touch', id: 'test', now: 2 },
    listPending: { op: 'listPending', now: 3 },
    submitPending: {
      op: 'submitPending',
      pubkey: 'f'.repeat(64),
      deviceName: 'test',
      deviceClass: 'desktop',
      remote: '127.0.0.1',
      now: 4,
    },
    rejectPending: { op: 'rejectPending', id: 'req1', pubkey: 'f'.repeat(64) },
    approvePending: { op: 'approvePending', id: 'req1', user: 'owner', now: 5 },
  },
  storage: { default: { client: 1, command: { op: 'open', database: 'hub', connection, timeout: 100 } } },
} satisfies { [K in keyof API]: Examples<API[K]['input']> };

type StoreCommand = Storage['storage']['input']['command'];
type Operation = Extract<StoreCommand, { op: 'use' }>['operation'];
const blob = { table: 'pending', column: 'archive', id: '7' };
const statements = {
  exec: { mode: 'exec', sql: 'BEGIN' },
  state: { mode: 'state' },
  get: { mode: 'get', sql: 'SELECT ?', params: [{ integer: '9223372036854775807' }] },
  all: { mode: 'all', sql: 'SELECT ?', params: [null] },
  run: { mode: 'run', sql: 'INSERT INTO t VALUES (?)', params: [{ offset: 0, length: 1 }] },
  readBlob: { mode: 'readBlob', blob, offset: 1, length: 3 },
  writeBlob: { mode: 'writeBlob', blob, offset: 0 },
} satisfies { [K in Operation['mode']]: Operation & { mode: K } };
const storage = {
  open: { op: 'open', database: 'installations', connection, timeout: 5000 },
  close: { op: 'close', connection },
  leave: { op: 'leave' },
} satisfies Examples<Exclude<StoreCommand, { op: 'use' }>>;
type Extra = { unknown: Method<null>; wait: Method<null>; finish: Method<null> };
const port = pipePort(process.stdin, process.stdout);
const abort = new AbortController();
let reversed = 0;
const peer = new RpcPeer<API & Extra, WorkspaceControl, never, 'started'>(
  {
    ...port,
    listen(receive, closed) {
      port.listen((chunk) => {
        // Exercise splits inside both lengths, the JSON and the binary body.
        for (let i = 0; i < chunk.length;) {
          const n = i < 8 ? 1 : 4093;
          receive(chunk.subarray(i, i + n));
          i += n;
        }
      }, closed);
    },
  },
  {
    async network(e, { bytes }) {
      assert.equal(e.op, 'message');
      assert.equal(bytes.length, (1 << 20) + 11);
      assert.equal(bytes.at(-1), 255);
      reversed++;
      return { value: null, bytes };
    },
  },
  {
    event: (e) => {
      if (e === 'started') abort.abort();
    },
  },
);
try {
  await Promise.all(
    (Object.keys(examples) as (keyof API)[]).flatMap((name) => Object.values(examples[name]).map((input) => peer.call(name, input))),
  );
  for (const command of Object.values(storage)) await peer.call('storage', { client: 1, command });
  for (const operation of Object.values(statements))
    await peer.call('storage', { client: 1, command: { op: 'use', connection, operation } });
  assert.equal(reversed, 1);
  await assert.rejects(peer.call('unknown', null), /method_not_found/);
  await assert.rejects(peer.call('net', { op: 'desktop', maxMessage: -1 }), /bad_params/);
  await assert.rejects(peer.call('ready', null, { bytes: new Uint8Array(8 << 20) }), /rpc_overflow/);
  await assert.rejects(peer.call('wait', null, { signal: abort.signal }), /abort/i);
  await assert.rejects(peer.call('finish', null), /rpc_closed/);
} finally {
  peer.close();
}
