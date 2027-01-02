import { digest } from './signing.ts';

// Called only in an execution host. The immutable import identity is the
// checked program itself. No client or archive path reaches the resolver.
export function importModule(code: Uint8Array, expected: string | undefined, sdk?: ReadonlyMap<string, unknown>) {
  if (!expected || digest(code) !== expected) throw Error('extension_mismatch');
  if (sdk) Object.defineProperty(globalThis, Symbol.for('workspace.sdk'), { configurable: true, value: sdk });
  const url = 'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
  return import(url);
}

export interface WorkerProgram {
  kind: 'package';
  config: unknown;
  bytes: Uint8Array;
  integrity: string;
}
