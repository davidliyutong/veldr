// The access log's operations on the hub's state worker thread
// (hosts/common/hub-state-worker.ts runs them for the kind 'vault'), which
// WorkerAccessLog (accesslog-worker.ts) requests.
import { stateLog } from '#shared/lib/state-worker.ts';
import { AccessLog, type AccessLogOptions } from './accesslog.ts';

/** What the worker thread of the access log starts with. */
export interface AccessLogWorkerData {
  kind: 'vault';
  options: Omit<AccessLogOptions, 'logger'>;
}

export function accessOperations(options: Omit<AccessLogOptions, 'logger'>) {
  const log = new AccessLog({ ...options, logger: stateLog });
  return {
    add: (_signal: AbortSignal, ...args: Parameters<AccessLog['add']>) => log.add(...args),
    list: (_signal: AbortSignal) => log.list(),
    close: (_signal: AbortSignal) => log.close(),
  };
}
