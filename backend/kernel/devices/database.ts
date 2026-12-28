// @state pairing-tables | Hub database and pairing namespace | file replacement or migration | check the borrowed handle and its supported columns | permit changes only under the current writer lock | Pairing store
// @state-input shared-database | The current connection and layout decide which pairing tables can be written
import type { DeviceCommand, DeviceResult, PairingSchemaState } from '#shared/host/devices.ts';
import { loadNativeAddonSync } from '#shared/native/index.ts';
import { NewerError, withShared } from '#shared/store/index.ts';
import { canonical, deviceService } from '#shared/store/service.ts';
import { MAX_PENDING_PAIR_REQUESTS } from '../access/types.ts';
import { Fail } from '../fail.ts';

export const MAX_PAIRED_DEVICES = 32;

export abstract class PairingTables {
  readonly path: string;
  readonly supervised: boolean;
  private readonly scope: 'devices' | 'access';
  private readonly run: <C extends DeviceCommand>(command: C) => DeviceResult[C['op']];

  protected constructor(path: string, scope: 'devices' | 'access') {
    this.path = path;
    this.scope = scope;
    // Ensure the shared database file (0600, WAL) and LAYOUT metadata exist
    // before handing off all pairing DDL, schema checks and DML to Rust.
    withShared(path, () => {});
    const service = deviceService(path);
    this.supervised = !!service;
    if (service) {
      this.run = service;
    } else {
      // A source-run process has no supervisor. Share the registry's
      // transactions, with the same layout and file checks as other stores.
      if ((globalThis as { Bun?: { isStandaloneExecutable?: boolean } }).Bun?.isStandaloneExecutable)
        throw Error('missing device registry');
      const addon = loadNativeAddonSync();
      this.run = (command) => withShared(this.path, () => JSON.parse(addon.deviceRegistry(canonical(this.path), JSON.stringify(command))));
    }
    this.prepare();
  }

  prepare(): PairingSchemaState {
    return this.command({ op: 'prepare' });
  }

  get readOnly(): boolean {
    const state = this.prepare();
    return this.scope === 'devices' ? state.devicesReadOnly : state.accessReadOnly;
  }

  protected command<C extends DeviceCommand>(command: C): DeviceResult[C['op']] {
    try {
      return this.run(command);
    } catch (e) {
      const code = (e as Error).message;
      switch (code) {
        case 'limit_exceeded':
          throw new Fail(code, 400, `at most ${MAX_PAIRED_DEVICES} paired devices allowed`);
        case 'pair_requests_full':
          throw new Fail(code, 429, `at most ${MAX_PENDING_PAIR_REQUESTS} pending pairing requests allowed`);
        case 'invalid':
          throw new Fail(code, 400);
        case 'not_found':
          throw new Fail(code, 404, 'not found or expired');
        case 'push_unavailable':
          throw new Fail(code, 409, 'push target unavailable for this device');
        case 'database_read_only':
          throw new Fail(code, 409, 'pairing database is read-only');
        case 'newer_database':
          throw new NewerError('pairing layout is newer than supported', 0);
        default:
          throw e;
      }
    }
  }
}
