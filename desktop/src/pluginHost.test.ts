import test from 'node:test';
import assert from 'node:assert/strict';
import type { EndpointSpecTable } from '@workspace/desktop-contract';
import { ALL_MODES, MAIN_ONLY, booleanSchema, voidSchema, type EndpointSpec } from '@workspace/desktop-contract/contract/schema';
import { desktopEndpoints as inspectionEndpoints } from '../../plugins/inspection/desktop/contract';
import { createDesktopPluginHost, type DesktopPluginIpc } from './pluginHost';

function makeTable(id: string) {
  return {
    ping: {
      name: `${id}.ping`,
      channel: `desktop:plugin:${id}:ping`,
      kind: 'call',
      windows: MAIN_ONLY,
      modes: ALL_MODES,
      params: voidSchema,
      result: booleanSchema,
      fallback: false,
    },
  } as const satisfies Record<string, EndpointSpec<unknown, unknown>>;
}

function makeDeps(pluginEndpoints?: Record<string, EndpointSpecTable>) {
  const registered: string[] = [];
  const ipcForPlugin = (pluginId: string): DesktopPluginIpc => ({
    handle(name) {
      registered.push(`${pluginId}:${name}`);
    },
    on(name) {
      registered.push(`${pluginId}:${name}`);
    },
  });
  return {
    registered,
    deps: {
      args: [],
      ipcForPlugin,
      ...(pluginEndpoints !== undefined ? { pluginEndpoints } : {}),
      audit() {},
      mainWindow: () => undefined,
      mainHubId: () => 'local',
      isSwitchingMainWindow: () => false,
      isQuitting: () => false,
      locale: () => 'en' as const,
      captureWindow: async () => undefined,
      showMessageBox: async () => ({ response: 1, checkboxChecked: false }),
      remoteSessionAlive: () => undefined,
    },
  };
}

test('host.ipc accepts only the exact endpoint table registered for the plugin id', () => {
  const alphaTable = makeTable('alpha');
  const betaTable = makeTable('beta');
  const { deps, registered } = makeDeps({ alpha: alphaTable, beta: betaTable });
  const controller = createDesktopPluginHost(deps);

  // Passing the exact registered table succeeds.
  controller.install({
    id: 'alpha',
    install(host) {
      const ipc = host.ipc(alphaTable);
      ipc.handle('ping', () => true);
    },
  });
  assert.deepEqual(registered, ['alpha:ping']);

  // Passing another plugin's table throws immediately.
  assert.throws(
    () =>
      controller.install({
        id: 'beta',
        install(host) {
          host.ipc(alphaTable);
        },
      }),
    /does not match its registered contract/,
  );

  // Passing a shallow copy of the plugin's own table also throws (strict object identity).
  const { deps: cloneDeps } = makeDeps({ alpha: alphaTable });
  const cloneController = createDesktopPluginHost(cloneDeps);
  assert.throws(
    () =>
      cloneController.install({
        id: 'alpha',
        install(host) {
          host.ipc({ ...alphaTable });
        },
      }),
    /does not match its registered contract/,
  );

  // A plugin without a registered contract table cannot call host.ipc.
  assert.throws(
    () =>
      cloneController.install({
        id: 'unregistered',
        install(host) {
          host.ipc(makeTable('unregistered'));
        },
      }),
    /does not match its registered contract/,
  );

  // Default registry (builtinDesktopPluginEndpoints) validates inspection's contract table.
  const { deps: defaultDeps } = makeDeps();
  const defaultController = createDesktopPluginHost(defaultDeps);
  assert.throws(
    () =>
      defaultController.install({
        id: 'inspection',
        install(host) {
          host.ipc({ ...inspectionEndpoints });
        },
      }),
    /does not match its registered contract/,
  );
  const { deps: defaultOkDeps, registered: defaultRegistered } = makeDeps();
  const defaultOkController = createDesktopPluginHost(defaultOkDeps);
  defaultOkController.install({
    id: 'inspection',
    install(host) {
      const ipc = host.ipc(inspectionEndpoints);
      ipc.handle('offer', () => false);
    },
  });
  assert.deepEqual(defaultRegistered, ['inspection:offer']);
});
