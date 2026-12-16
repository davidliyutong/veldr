// Multiple desktop clients paired to the same headless backend Hub (PLAN.md §2.2):
// verifies concurrent pairing & device presence (`GET /api/devices`), live
// multi-client sync of backend state (machine label & terminals) while UI-side
// settings remain local to each desktop client, and immediate selective
// revocation that disconnects only the revoked client while keeping the other
// client connected and operational.

import { Desktop, desktopUnavailable } from '../harness/desktop';
import { expect, test } from '../harness/fixtures';
import { renameLocalMachine, newTerminalTab, run, terminalOfPane } from '../harness/ui';
import { waitFor } from '../harness/wait';

test('multiple desktop clients paired to one backend Hub sync live, isolate UI settings, and handle selective revocation', async ({
  instance,
  term,
}, info) => {
  test.setTimeout(180_000);
  const why = desktopUnavailable();
  info.skip(!!why, why);

  const clientA = await Desktop.launch();
  const clientB = await Desktop.launch();
  let connA: Awaited<ReturnType<Desktop['connectRemote']>> | undefined;
  let connB: Awaited<ReturnType<Desktop['connectRemote']>> | undefined;

  try {
    connA = await clientA.connectRemote(instance, { name: 'Shared Backend', deviceName: 'Desktop Client A' });
    connB = await clientB.connectRemote(instance, { name: 'Shared Backend', deviceName: 'Desktop Client B' });

    expect(connA.hubId).toBe(instance.hubId);
    expect(connB.hubId).toBe(instance.hubId);
    expect(connA.devicePubkey).not.toBe(connB.devicePubkey);

    // 1. Presence: backend Hub lists both paired desktop clients with distinct
    //    device IDs, desktop class, and recorded lastSeen timestamps.
    const listed = await instance.api<{
      hubId: string;
      devices: Array<{ id: string; pubkey: string; name: string; deviceClass: string; lastSeen: number | null }>;
    }>('GET', '/api/devices');
    expect(listed.hubId).toBe(instance.hubId);
    const devA = listed.devices.find((d) => d.pubkey === connA!.devicePubkey);
    const devB = listed.devices.find((d) => d.pubkey === connB!.devicePubkey);
    expect(devA).toBeDefined();
    expect(devB).toBeDefined();
    expect(devA!.id).not.toBe(devB!.id);
    expect(devA!.name).toBe('Desktop Client A');
    expect(devB!.name).toBe('Desktop Client B');
    expect(devA!.deviceClass).toBe('desktop');
    expect(devB!.deviceClass).toBe('desktop');
    expect(devA!.lastSeen).not.toBeNull();
    expect(devB!.lastSeen).not.toBeNull();

    // 2. Live multi-client backend sync: a machine label update and a terminal
    //    opened from client A propagate immediately to client B.
    const before = await renameLocalMachine(clientA, 'shared-workstation');
    await expect(connA.win.locator('.machine-label', { hasText: 'shared-workstation' })).toBeVisible();
    await expect(connB.win.locator('.machine-label', { hasText: 'shared-workstation' })).toBeVisible();

    await expect(clientB.api('PUT', '/api/m/local/label', { before, after: 'stale-name' })).rejects.toThrow('409');
    await newTerminalTab(connA.win);
    const addr = await terminalOfPane(term, 1);
    await expect(connB.win.getByRole('tablist', { name: 'Tabs' }).getByRole('tab')).toHaveCount(1);
    await run(connA.win, term, addr, 'echo sync-$((21*2))', /^sync-42$/m);
    await expect(connB.win.getByRole('toolbar', { name: /^Pane: bash/ })).toBeVisible();

    // 3. UI-side isolation: changing a UI-owned setting on client A stays local
    //    to client A's built-in Hub and does not affect client B.
    await clientA.setUiSetting('appearance.theme', 'light');
    await waitFor(
      async () => {
        const resA = await clientA.api<{ values?: Record<string, { value?: unknown }> }>('GET', '/api/ui/settings');
        return resA.values?.['appearance.theme']?.value === 'light';
      },
      { what: 'client A UI theme update' },
    );
    const uiB = await clientB.api<{ values?: Record<string, { value?: unknown }> }>('GET', '/api/ui/settings');
    expect(uiB.values?.['appearance.theme']?.value).not.toBe('light');

    // 4. Selective revocation: revoking client B from client A disconnects B
    //    immediately while client A stays connected and operational.
    const revoked = await clientA.api<{ revoked: string; disconnected: number }>('DELETE', `/api/devices/${encodeURIComponent(devB!.id)}`);
    expect(revoked.revoked).toBe(devB!.id);

    await waitFor(
      async () => {
        const st = await connB!.win.evaluate(async () => (await fetch('/api/machines')).status);
        return st === 401;
      },
      { what: 'client B to observe revocation', timeout: 15_000 },
    );
    await expect(connB.win.getByTestId('remote-disconnect-banner')).toBeVisible({ timeout: 15_000 });
    await expect(connB.win.getByTestId('remote-disconnect-banner')).toHaveAttribute('data-hub-state', 'revoked');

    // Client A remains connected and its terminal still runs commands.
    await expect(connA.win.locator('.statusbar .conn.on')).toBeVisible();
    const machinesFromA = await clientA.api<Array<{ id: string; label?: string }>>('GET', '/api/machines');
    expect(machinesFromA.find((m) => m.id === 'local')?.label).toBe('shared-workstation');
    await connA.win.locator('.pane:has(> .pane-header.focused) .term-host').click();
    await run(connA.win, term, addr, 'echo alive-$((6*7))', /^alive-42$/m);

    // Backend paired devices list no longer includes client B.
    const after = await instance.api<{ devices: Array<{ id: string }> }>('GET', '/api/devices');
    expect(after.devices.some((d) => d.id === devB!.id)).toBe(false);
    expect(after.devices.some((d) => d.id === devA!.id)).toBe(true);
  } finally {
    if (connB) clientB.unregisterRemoteTarget(connB.target);
    if (connA) clientA.unregisterRemoteTarget(connA.target);
    await clientB.close();
    await clientA.close();
  }
});
