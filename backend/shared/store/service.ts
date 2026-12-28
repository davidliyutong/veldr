// The store has synchronous transaction callbacks. Its I/O worker services
// these ports independently of the calling event loop and reverse RPCs.
// No filename, namespace, or plugin database crosses this boundary.
import type { DeviceCommand, DeviceResult } from '../host/devices.ts';
import { DATA_DIR_NAME } from '#shared/lib/brand.ts';
import { realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { MessageChannel, receiveMessageOnPort, type MessagePort } from 'node:worker_threads';
import type { SQLInputValue, SQLOutputValue, StatementResultingChanges } from 'node:sqlite';
import type { Method, Reply } from '../../../packages/services/src/rpc.ts';

export const HUB_DB = 'hub';
export const INSTALLATIONS_DB = 'plugins.db';
const BLOB_PART = 1 << 20;

// A plugin or a machine database can have the same basename as a hub.
// Reserve only databases in their actual namespace positions.
function namespaceDatabase(file: string) {
  const name = basename(file);
  const parent = dirname(file);
  const packages = name === INSTALLATIONS_DB && basename(dirname(parent)) === 'hosts';
  const dir = basename(packages ? dirname(dirname(parent)) : parent);
  if (dir !== DATA_DIR_NAME && !dir.startsWith(DATA_DIR_NAME + '-')) return;
  if (packages) return 'installations';
  if (name === HUB_DB + '.db' || (name.startsWith(HUB_DB + '-') && name.endsWith('.db'))) return 'hub';
}

type Cell = string | number | null | { integer: string } | { offset: number; length: number };
type Row = Record<string, Cell>;
type Blob = { table: string; column: string; id: string };
type Operation =
  | { mode: 'state' }
  | { mode: 'readBlob'; blob: Blob; offset: number; length: number }
  | { mode: 'writeBlob'; blob: Blob; offset: number }
  | { mode: 'exec'; sql: string }
  | { mode: 'run' | 'get' | 'all'; sql: string; params: Cell[] };
type Command =
  | { op: 'open'; database: 'hub' | 'installations'; connection: number; timeout: number }
  | { op: 'use'; connection: number; operation: Operation }
  | { op: 'close'; connection: number }
  | { op: 'leave' };
type Result = Row | Row[] | null;
export type Storage = { storage: Method<{ client: number; command: Command }, Result> };
type Job = { command: Command; bytes?: Uint8Array } | { devices: DeviceCommand };
export type StoreJob = { join: MessagePort } | (Job & { signal: Int32Array });
export type StoreReply = { reply: Reply<Result | DeviceResult[keyof DeviceResult]> } | { error: string; errcode?: number };
export interface StoreLink {
  port: MessagePort;
  database?: string;
  installations?: string;
}
type Output = Record<string, SQLOutputValue>;
export interface Statement {
  run(...values: SQLInputValue[]): StatementResultingChanges;
  get(...values: SQLInputValue[]): Output | undefined;
  all(...values: SQLInputValue[]): Output[];
  iterate(...values: SQLInputValue[]): IterableIterator<Output>;
}
export interface Connection {
  prepare(sql: string): Statement;
  exec(sql: string): void;
  close(): void;
  readonly isTransaction?: boolean;
  readBlob?(blob: Blob, size: number): Uint8Array;
  writeBlob?(blob: Blob, data: Uint8Array): void;
}

let service: StoreLink | undefined;
let sequence = 0;
export function bindStore(value: StoreLink) {
  service = value;
}
export function canonical(file: string) {
  return join(realpathSync(dirname(file)), basename(file));
}
export function selectHubDatabase(file: string, host: string) {
  if (!service) throw Error('no storage service');
  service.database = canonical(file);
  service.installations = join(dirname(service.database), 'hosts', host, INSTALLATIONS_DB);
}
export function workerStore(): StoreLink | undefined {
  if (!service?.database) return;
  const { port1, port2 } = new MessageChannel();
  service.port.postMessage({ join: port2 } satisfies StoreJob, [port2]);
  return { ...service, port: port1 };
}

const unavailable = new WeakSet<MessagePort>();
function call(port: MessagePort, command: Command, bytes?: Uint8Array) {
  return submit(port, { command, bytes }) as Reply<Result>;
}

function submit(port: MessagePort, job: Job) {
  if (unavailable.has(port)) throw Error('store: writer unavailable');
  const signal = new Int32Array(new SharedArrayBuffer(4));
  port.postMessage({ ...job, signal } satisfies StoreJob);
  if (Atomics.wait(signal, 0, 0, 35_000) === 'timed-out') {
    // A call with no receipt must never consume the next call's result.
    unavailable.add(port);
    port.close();
    throw Error('store: writer unavailable');
  }
  const response = receiveMessageOnPort(port)?.message as StoreReply | undefined;
  if (!response) {
    unavailable.add(port);
    port.close();
    throw Error('store: no reply');
  }
  if ('error' in response) {
    throw Object.assign(Error(response.error), { name: 'SQLiteError', errcode: response.errcode, errno: response.errcode });
  }
  return response.reply;
}
function params(values: SQLInputValue[]) {
  const blobs: Uint8Array[] = [];
  let offset = 0;
  const params = values.map((v): Cell => {
    if (typeof v === 'bigint') return { integer: v.toString() };
    if (!ArrayBuffer.isView(v)) {
      if (typeof v === 'number' && !Number.isFinite(v)) throw Error('nonfinite SQL number');
      return v;
    }
    const length = v.byteLength;
    const cell = { offset, length };
    offset += length;
    blobs.push(new Uint8Array(v.buffer, v.byteOffset, length));
    return cell;
  });
  return { params, bytes: blobs.length ? Buffer.concat(blobs) : undefined };
}
function row(record: Row, bytes?: Uint8Array): Output {
  const out: Output = Object.create(null);
  for (const [key, value] of Object.entries(record)) {
    if (value === null || typeof value !== 'object') out[key] = value;
    else if ('integer' in value) out[key] = BigInt(value.integer);
    else out[key] = bytes?.slice(value.offset, value.offset + value.length) ?? new Uint8Array();
  }
  return out;
}
export function deviceService(file: string) {
  if (!service?.database) return;
  if (canonical(file) !== service.database) throw Error('unexpected pairing database');
  const { port } = service;
  return <C extends DeviceCommand>(devices: C): DeviceResult[C['op']] => submit(port, { devices }).value as DeviceResult[C['op']];
}

export function hubConnection(file: string, timeout: number): Connection | undefined {
  const database = namespaceDatabase(file);
  if (!database) return;
  const selected = database === 'hub' ? service?.database : service?.installations;
  if (!service || !selected || canonical(file) !== selected) {
    const runtime = globalThis as { Bun?: { isStandaloneExecutable?: boolean } };
    if (runtime.Bun?.isStandaloneExecutable) throw Error('hub writer unavailable');
    return;
  }
  const { port } = service;
  const connection = ++sequence;
  call(port, { op: 'open', database, connection, timeout });
  let closed = false;
  const use = (operation: Operation, bytes?: Uint8Array) => {
    if (closed) throw Error('store: closed');
    return call(port, { op: 'use', connection, operation }, bytes);
  };
  return {
    readBlob(blob, size) {
      const target = new Uint8Array(size);
      for (let offset = 0; offset < size; offset += BLOB_PART) {
        const length = Math.min(size - offset, BLOB_PART);
        const { bytes } = use({ mode: 'readBlob', blob, offset, length });
        if (bytes?.length !== length) throw Error('incomplete database blob');
        target.set(bytes, offset);
      }
      return target;
    },
    writeBlob(blob, data) {
      for (let offset = 0; offset < data.length; offset += BLOB_PART) {
        const part = data.subarray(offset, offset + BLOB_PART);
        use({ mode: 'writeBlob', blob, offset }, new Uint8Array(part));
      }
    },
    get isTransaction() {
      const { value } = use({ mode: 'state' });
      if (!value || Array.isArray(value)) throw Error('missing transaction state');
      return value.transaction === 1;
    },
    close() {
      if (closed) return;
      closed = true;
      call(port, { op: 'close', connection });
    },
    exec(sql) {
      use({ mode: 'exec', sql });
    },
    prepare(sql) {
      function execute(mode: 'get' | 'all' | 'run', args: SQLInputValue[]) {
        const encoded = params(args);
        return use({ sql, mode, params: encoded.params }, encoded.bytes);
      }
      function all(...args: SQLInputValue[]) {
        const { value, bytes } = execute('all', args);
        if (!Array.isArray(value)) throw Error('missing rows');
        return value.map((v) => row(v, bytes));
      }
      return {
        get(...args) {
          const { value, bytes } = execute('get', args);
          if (value && !Array.isArray(value)) return row(value, bytes);
        },
        all,
        iterate(...args) {
          return all(...args).values();
        },
        run(...args) {
          const { value, bytes } = execute('run', args);
          if (!value || Array.isArray(value)) throw Error('missing write receipt');
          const { lastInsertRowid, changes } = row(value, bytes);
          if ((typeof lastInsertRowid !== 'number' && typeof lastInsertRowid !== 'bigint') || typeof changes !== 'number')
            throw Error('invalid receipt');
          return { lastInsertRowid, changes };
        },
      };
    },
  };
}
