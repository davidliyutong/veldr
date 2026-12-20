// SSH machines: a container running OpenSSH (harness/sshd.ts) added as a
// user adds one, reached with the instance's own throwaway key. Skipped
// without Docker (failing instead with E2E_REQUIRE_DOCKER=1).

import { test, expect, type Locator, type Page } from '../../../e2e/harness/fixtures';
import { AGENT, chatPane, log, send } from '../../../e2e/harness/chat';
import type { Instance } from '../../../e2e/harness/instance';
import { ALIAS, HOME, USER, type SSHMachine } from '../../../e2e/harness/sshd';
import { TermClient } from '../../../e2e/harness/term';
import { cdInTerminal, mod, explorer, focusTerminal, newTerminalTab, run, terminalOfPane } from '../../../e2e/harness/ui';
import { waitFor } from '../../../e2e/harness/wait';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { paths } from '../../../e2e/harness/paths';

/** The SSH machine of the hub, once its state is `status`. */
async function remote(inst: Instance, status = 'ready', timeout = 60_000) {
  return waitFor(
    async () => {
      const m = (await inst.machines()).find((x) => x.id !== 'local');
      return m?.status === status ? m : null;
    },
    { what: `the SSH machine ${status}`, timeout },
  );
}

/** Adds the container as a machine through the API, as the Add Machine dialog does. */
async function addMachine(inst: Instance): Promise<string> {
  await inst.api('POST', '/api/machines', { target: ALIAS, label: '' });
  return (await remote(inst)).id;
}

/** The sidebar's row of the SSH machine, and its body. */
function machineRow(page: Page): { head: Locator; body: Locator } {
  const box = page.locator('.machine').filter({ has: page.locator('.machine-label', { hasText: ALIAS }) });
  return { head: box.locator('.machine-head'), body: box.locator('.machine-body') };
}

/** Shows the machine's terminals in the page: its workspace, selected. */
async function showMachine(page: Page) {
  const { body } = machineRow(page);
  await body.getByRole('treeitem', { name: 'Show its terminals' }).click();
  await expect(body.locator('.ws-item.selected')).toBeVisible({ timeout: 30_000 });
}

/** A new terminal tab on the machine shown, its address once a prompt shows. */
async function remoteTerminal(page: Page, term: TermClient): Promise<string> {
  await newTerminalTab(page);
  return terminalOfPane(term, 1);
}

async function pidOf(sshd: SSHMachine, re: RegExp): Promise<string[]> {
  return (await sshd.processes()).filter((p) => re.test(p));
}

/** A terminal of the node's own terminal core, the default: its pty-holder;
 * not the chat host's, the product's own hidden terminal, which the page
 * starts whenever the machine is ready. */
const HOLDER = /\/pty-holder (?!.*\schat-host\s).*--sock /;

test('an SSH machine added from the sidebar runs terminals and shows its files', async ({ app, instance, sshd }) => {
  // The sidebar head's Add Machine opens its dialog, which offers the alias
  // of the ssh configuration.
  await app.locator('.sidebar-head').getByRole('button', { name: 'Add Machine…' }).click();
  const dialog = app.getByRole('dialog', { name: 'Add machine' });
  // The hosts are suggestions of the field the dialog focuses, in a list
  // drawn under it.
  await expect(dialog.getByRole('combobox')).toBeFocused();
  const option = app.getByRole('listbox').getByRole('option', { name: new RegExp(ALIAS) });
  await expect(option).toContainText(`${USER}@127.0.0.1`);
  await option.click();
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(app.locator('[data-toasts]')).toContainText(`Added ${ALIAS}.`);
  const m = await remote(instance);
  expect(m.platform).toMatch(/^linux\//);
  await expect(machineRow(app).head.locator('.mstatus.ms-ready')).toBeVisible();

  // A terminal on the machine: input and output go through the page, and
  // its shell runs in the container.
  await showMachine(app);
  const term = new TermClient(instance, m.id);
  try {
    const addr = await remoteTerminal(app, term);
    await run(app, term, addr, 'echo "$(uname -s) $(hostname) $(whoami) $((6*7))"', new RegExp(`^Linux ${sshd.hostname} ${USER} 42$`, 'm'));
    // The node's own core: a pty-holder per terminal, no herdr-core.
    expect((await pidOf(sshd, HOLDER)).length).toBeGreaterThanOrEqual(1);
    expect(await pidOf(sshd, /herdr-core serve/)).toEqual([]);
    expect((await remote(instance)).hc?.kind).toBe('internal');

    // The explorer follows the terminal into the machine's home.
    await sshd.user('mkdir -p projects && echo remote > remote-notes.txt');
    const tree = await explorer(app);
    await expect(tree.getByRole('treeitem', { name: 'remote-notes.txt' })).toBeVisible();
    await expect(tree.getByRole('treeitem', { name: 'projects' })).toBeVisible();
    await expect(app.getByRole('navigation', { name: 'Folder shown' }).locator('[aria-current="location"]')).toHaveAttribute(
      'data-path',
      HOME,
    );
  } finally {
    term.close();
  }
});

test('an SSH machine that drops shows offline, then comes back with its terminals', async ({ app, instance, sshd }) => {
  const id = await addMachine(instance);
  await showMachine(app);
  const term = new TermClient(instance, id);
  try {
    const addr = await remoteTerminal(app, term);
    await run(app, term, addr, 'echo "before-$((6*7))"', /^before-42$/m);
    const core = await pidOf(sshd, HOLDER);
    expect(core.length).toBeGreaterThanOrEqual(1);
    const workspaces = (await term.layout()).workspaces?.length;

    // The connection drops and sshd refuses new ones: the machine shows
    // offline and the hub keeps trying.
    await sshd.offline();
    const { head, body } = machineRow(app);
    await expect(head.locator('.mstatus.ms-error')).toBeVisible({ timeout: 60_000 });
    await expect(body.locator('.machine-status.ms-error')).toContainText('Error');
    await remote(instance, 'error', 5_000);

    // Back: the same terminals' pty-holders, the terminal and workspace as they were.
    await sshd.online();
    await expect(head.locator('.mstatus.ms-ready')).toBeVisible({ timeout: 60_000 });
    await expect(body.locator('.ws-item.selected')).toBeVisible({ timeout: 30_000 });
    expect(await pidOf(sshd, HOLDER)).toEqual(core);
    await waitFor(async () => (await term.live()).some((t) => t.address === addr), { what: `${addr} live again`, timeout: 30_000 });
    expect((await term.layout()).workspaces?.length).toBe(workspaces);
    await term.waitScreen(addr, /^before-42$/m);
    await focusTerminal(app);
    await run(app, term, addr, 'echo "after-$((6*7))"', /^after-42$/m);
  } finally {
    term.close();
  }
});

test('a lost save reply across SSH disconnect recovers the written revision without replay', async ({ app, instance, sshd }) => {
  test.setTimeout(120_000);
  const id = await addMachine(instance);
  await showMachine(app);
  await sshd.user('printf initial > receipt.txt');
  const term = new TermClient(instance, id);
  try {
    await remoteTerminal(app, term);
    const tree = await explorer(app);
    await tree.getByRole('treeitem', { name: 'receipt.txt' }).dblclick();
    const lines = app.locator('.files-editor .monaco-editor .view-lines');
    const dirty = app.locator('.files-dirty');
    await expect(lines).toContainText('initial');
    // Keep the real write and the real SSH outage. Drop only the already
    // committed response at the renderer boundary to fix the ordering.
    const probe = await app.evaluateHandle((path) => {
      const original = window.fetch;
      const writes: { digest: string | null; force: boolean }[] = [];
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      let committed = false,
        reads = 0;
      window.fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input), location.href);
        const matches = url.searchParams.get('path') === path;
        const write = matches && url.pathname.endsWith('/p/files/write');
        if (write) writes.push({ digest: url.searchParams.get('sha256'), force: url.searchParams.has('force') });
        const response = await original.call(window, input, init);
        if (write && writes.length === 1 && response.ok) {
          await response.arrayBuffer();
          committed = true;
          await gate;
          throw new TypeError('lost reply');
        }
        if (committed && matches && response.ok && url.pathname.endsWith('/file') && url.searchParams.get('max_size') === '9') reads++;
        return response;
      };
      return {
        report: () => ({ committed, writes, reads }),
        release,
        restore: () => {
          release();
          window.fetch = original;
        },
      };
    }, HOME + '/receipt.txt');
    try {
      const report = () => probe.evaluate((p) => p.report());
      await lines.click();
      await app.keyboard.press(mod + '+a');
      await app.keyboard.type('submitted');
      await app.keyboard.press(mod + '+s');
      await waitFor(async () => (await report()).committed, { what: 'successful write before dropping reply' });
      expect(await sshd.user('cat receipt.txt')).toBe('submitted');
      await app.keyboard.press(mod + '+a');
      await app.keyboard.type('next-edit');
      await sshd.offline();
      await expect(machineRow(app).head.locator('.mstatus.ms-error')).toBeVisible({ timeout: 60000 });
      await probe.evaluate((p) => p.release());
      await expect(app.locator('[data-toasts]')).toContainText('Save unconfirmed');
      await sshd.online();
      await expect(machineRow(app).head.locator('.mstatus.ms-ready')).toBeVisible({ timeout: 60000 });
      await waitFor(async () => (await report()).reads > 0, { what: 'read-back of the submitted bytes' });
      await expect(lines).toContainText('next-edit');
      await expect(dirty).toHaveCount(1);
      expect(await sshd.user('cat receipt.txt')).toBe('submitted');
      expect((await report()).writes).toHaveLength(1);
      await lines.click();
      await app.keyboard.press(mod + '+s');
      await expect(dirty).toHaveCount(0);
      expect(await sshd.user('cat receipt.txt')).toBe('next-edit');
      expect((await report()).writes).toEqual(
        ['initial', 'submitted'].map((s) => ({ digest: createHash('sha256').update(s).digest('hex'), force: false })),
      );
    } finally {
      await probe.evaluate((p) => p.restore()).catch(() => {});
      await probe.dispose();
    }
  } finally {
    term.close();
  }
});

test('node upgrade keeps a live PTY and a busy chat until the host can yield', async ({ app, instance, sshd }) => {
  test.setTimeout(150_000);
  const id = await addMachine(instance);
  await showMachine(app);
  const host = async (hub: Instance) => {
    const { hosts } = await hub.api<{ hosts: { machine: string; pid?: number; version?: string }[] }>('GET', '/api/p/chat/hosts?refresh=1');
    return hosts.find((h) => h.machine === id);
  };
  const chats = async (hub: Instance) =>
    (await hub.api<{ chats: { id: string; sessionId: string; state: string; seq: number }[] }>('GET', `/api/m/${id}/p/chat/chats`)).chats;
  const term = new TermClient(instance, id);
  let peer: Instance | undefined;
  let second: TermClient | undefined;
  try {
    await sshd.user('mkfifo takeover-gate');
    const rec = await term.call<{ address: string }>('terminal.run', {
      argv: ['/bin/sh', '-c', 'echo "original-$$"; read -r word < "$HOME/takeover-gate" && echo "$word-$$"; sleep 600'],
    });
    const initial = await term.waitScreen(rec.address, /original-\d+/);
    const pid = /original-(\d+)/.exec(initial)![1];
    await app.locator('[data-new-tab-kinds]').first().click();
    await app.getByRole('menuitem', { name: `${AGENT} Chat` }).click();
    const pane = chatPane(app);
    await expect(pane.locator('.chat-state')).toHaveText('Ready', { timeout: 30_000 });
    await send(pane, 'before takeover');
    await expect(log(pane)).toContainText('Echo #1: before takeover');
    await send(pane, 'hold');
    await expect(pane.locator('.chat-state')).toHaveText('Working');
    const original = await host(instance);
    expect(original?.version).toBe(paths.initialVersion);
    expect(original?.pid).toBeGreaterThan(1);
    const [active] = await chats(instance);
    expect(active.sessionId).toBeTruthy();
    expect(active.state).toBe('working');
    const newer = (peer = await instance.peer(paths.hubNewer));
    const upgraded = async (h: Instance) => (await h.machines()).find((m) => m.id === id)?.info?.version === paths.newerVersion;
    await waitFor(async () => (await upgraded(instance)) && (await upgraded(newer)), {
      what: 'both hubs on the upgraded node',
      timeout: 60_000,
    });
    second = new TermClient(newer, id);

    // This authorized demand can request an upgrade. Observation below
    // cannot start a host or advance a deferred transition.
    await newer.api('POST', `/api/m/${id}/p/chat/agents?refresh=1`);
    expect(await host(newer)).toMatchObject({ pid: original!.pid, version: paths.initialVersion });
    expect(await chats(newer)).toMatchObject([{ id: active.id, sessionId: active.sessionId, state: 'working' }]);
    await expect(pane.locator('.chat-state')).toHaveText('Working');
    await pane.getByRole('button', { name: 'Stop', exact: true }).click();
    await waitFor(
      async () => {
        const current = await host(newer);
        return current?.version === paths.newerVersion && !!current.pid && current.pid !== original!.pid;
      },
      { what: 'idle replacement with no second start request', timeout: 30_000, interval: 400 },
    );
    await sshd.user(`timeout 5 sh -c 'echo continued > takeover-gate'`);
    for (const client of [term, second]) await client.waitScreen(rec.address, new RegExp('continued-' + pid + '\\b'));
    await expect(pane.getByRole('textbox', { name: `Message to ${AGENT}` })).toBeEnabled({ timeout: 20_000 });
    await send(pane, 'after takeover');
    await expect(log(pane)).toContainText('Echo #3: after takeover', { timeout: 20_000 });
    const history = await log(pane).innerText();
    expect(history.match(/Echo #1: before takeover/g)).toHaveLength(1);
    expect(history.match(/Echo #3: after takeover/g)).toHaveLength(1);
    for (const hub of [instance, newer]) {
      const all = await chats(hub);
      expect(all).toMatchObject([{ id: active.id, sessionId: active.sessionId }]);
      expect(all[0].seq).toBeGreaterThan(active.seq);
      expect((await host(hub))?.version).toBe(paths.newerVersion);
    }
  } finally {
    second?.close();
    term.close();
    await peer?.stop();
  }
});

test('a chat on an SSH machine shows it offline and goes on, and nothing stays when the hub stops', async ({ app, instance, sshd }) => {
  // An upload of the machine build, an outage and the machine's cleanup
  // in one test: about 45 s alone, more beside the suite's other workers.
  test.setTimeout(150_000);
  const id = await addMachine(instance);
  await showMachine(app);
  // A chat in a new tab on the machine shown.
  await app.locator('[data-new-tab-kinds]').first().click();
  await app.getByRole('menuitem', { name: `${AGENT} Chat` }).click();
  const pane = chatPane(app);
  const state = pane.locator('.chat-state');
  await expect(state).toHaveText('Ready', { timeout: 30_000 });
  await send(pane, 'hello remote');
  await expect(log(pane)).toContainText('Echo #1: hello remote');
  // The agent runs on the machine, its session in the machine's home.
  expect(await pidOf(sshd, /kimi acp/)).toHaveLength(1);
  await sshd.user('ls .fakeacp | grep -q .');

  // A turn that keeps working while the machine is away.
  await send(pane, 'hold');
  await expect(state).toHaveText('Working');
  await sshd.offline();
  await expect(state).toHaveText('Reconnecting', { timeout: 60_000 });
  await expect(pane).toContainText('Not connected: the chat goes on once the machine or this window connects again.');

  // Back: the turn is still running on the machine; stopped, the session
  // goes on where it was.
  await sshd.online();
  await expect(state).toHaveText('Working', { timeout: 60_000 });
  await pane.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(state).toHaveText('Ready');
  await send(pane, 'again');
  await expect(log(pane)).toContainText('Echo #3: again');

  // Rule 6: the terminal core stopped from the machine's menu ends its
  // terminals, the chat host and the agents it ran; the hub stopped, its
  // `node dial` on the machine ends with the ssh session, and the node
  // without a client after NodeIdle (15 s).
  const mine = /pty-holder|herdr-core|chat-host|kimi|node --instance|node dial/;
  expect(await pidOf(sshd, /node dial/)).toHaveLength(1);
  expect(await pidOf(sshd, /node --instance/)).toHaveLength(1);
  await instance.api('POST', `/api/m/${id}/hc/stop`);
  await waitFor(async () => (await pidOf(sshd, /pty-holder|herdr-core|chat-host|kimi/)).length === 0, {
    what: 'the terminal core, the chat host and the agent to end on the machine',
    timeout: 45_000,
  });
  await instance.stopHub();
  await waitFor(async () => (await pidOf(sshd, /node dial/)).length === 0, { what: 'node dial to end on the machine', timeout: 30_000 });
  await waitFor(async () => (await pidOf(sshd, mine)).length === 0, { what: 'the node to end on the machine', timeout: 45_000 });
});

test.describe('a machine whose host key the hub does not trust yet', () => {
  test.use({ sshdOptions: { trusted: false } });

  test("asks in the sign-in with the key's fingerprint, and trusts it in the hub's own known hosts only", async ({
    app,
    instance,
    sshd,
  }) => {
    const userKnown = join(instance.home, '.ssh', 'known_hosts');
    const before = readFileSync(userKnown, 'utf8');
    await instance.api('POST', '/api/machines', { target: ALIAS, label: '' });
    // The hub's ssh does not read the user's known hosts: it asks.
    await remote(instance, 'auth_required');
    await app
      .locator('.machine')
      .filter({ has: app.locator('.machine-label', { hasText: ALIAS }) })
      .getByRole('button', { name: 'Sign in…' })
      .click();
    const dialog = app.getByRole('dialog', { name: `New host key · ${ALIAS}` });
    await expect(dialog.locator('[data-fingerprint]')).toHaveText(sshd.fingerprint);
    await dialog.getByRole('button', { name: 'Trust Key and Continue' }).click();
    await remote(instance, 'ready');
    // The key is in the hub's file, through ProxyJump-safe -F; the user's
    // own file is as it was.
    const hubKnown = readFileSync(join(instance.home, `.${paths.slug}-${instance.name}`, 'known_hosts'), 'utf8');
    expect(hubKnown).toContain(sshd.hostKey.split(' ')[1]);
    expect(readFileSync(userKnown, 'utf8')).toBe(before);
  });
});

test('global settings never write either machine override after revisiting machine settings', async ({ app, instance, sshd }) => {
  test.setTimeout(120000);
  expect(sshd.hostname).toBeTruthy();
  const remoteId = await addMachine(instance);
  const key = 'chat.globalInstructions';
  const overrides = { local: 'local fixture', [remoteId]: 'remote fixture' };
  for (const [machine, value] of Object.entries(overrides)) {
    await instance.api('PUT', '/api/backend/settings', { key, machine, value });
  }
  const saved = async () => {
    const data = await instance.api<{ values: Record<string, { value: string; machines: Record<string, string> }> }>(
      'GET',
      '/api/backend/settings',
    );
    return data.values[key];
  };
  expect((await saved()).machines).toEqual(overrides);
  await showMachine(app);
  await newTerminalTab(app);
  const scope = app.locator('.settings-page .settings-scope');
  const row = app.locator('.settings-page [data-key="chat.globalInstructions"] textarea');
  const find = async () => {
    await app.getByPlaceholder('Search settings').fill('Global agent instructions');
    await expect(row).toBeVisible();
  };
  for (const state of ['active', 'hidden', 'closed']) {
    // Ask for the local machine explicitly while the SSH workspace is selected.
    const local = app.locator('.machine[data-machine="local"] .machine-label');
    await local.click({ button: 'right' });
    await app.getByRole('menuitem', { name: 'Machine Settings…' }).click();
    await expect(scope).toContainText('Machine:');
    await find();
    await expect(row).toHaveValue(overrides.local);
    if (state === 'hidden') await app.locator('.tab:not(.settings-tab)').first().click();
    if (state === 'closed') await app.locator('.settings-tab .tab-close').click();
    await app.locator('[data-head-action="app.settings"]').click();
    await expect(scope).toContainText('Me (All Machines)');
    await expect(app.locator('.settings-tab')).toHaveCount(1);
    await find();
    const next = 'global ' + state;
    await row.fill(next);
    await row.blur();
    await expect.poll(async () => (await saved()).value).toBe(next);
    expect((await saved()).machines).toEqual(overrides);
  }
});

test('cross-machine cut retries only the skipped source after cancelling a duplicate', async ({ app, instance, sshd, term }) => {
  test.setTimeout(150_000);
  const id = await addMachine(instance);
  await sshd.user('mkdir incoming');
  for (const name of ['first', 'second']) {
    mkdirSync(join(instance.work, name));
    writeFileSync(join(instance.work, name, 'report.txt'), name);
  }
  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), instance.work);
  const tree = await explorer(app);
  const row = (path: string) => tree.locator(`[role="treeitem"][data-path="${path}"]`);
  const first = row(join(instance.work, 'first'));
  const second = row(join(instance.work, 'second'));
  await first.click();
  await second.click();
  await second.click({ modifiers: [mod] });
  for (const name of ['first', 'second']) {
    const file = row(join(instance.work, name, 'report.txt'));
    await file.click({ modifiers: [mod] });
    await expect(file).toHaveAttribute('aria-selected', 'true');
  }
  await expect(app.locator('.files-status-text')).toHaveText('2 selected · 2 files');
  // Use renderer clipboard events without touching the OS clipboard.
  const payload = await tree.evaluate((el) => {
    const data = new DataTransfer();
    const handled = !el.dispatchEvent(new ClipboardEvent('cut', { clipboardData: data, bubbles: true, cancelable: true }));
    return handled ? data.types.map((type) => [type, data.getData(type)] as const) : [];
  });
  expect(payload.length).toBeGreaterThan(0);
  await showMachine(app);
  const remoteTerm = new TermClient(instance, id);
  try {
    await remoteTerminal(app, remoteTerm);
    const dest = row(join(HOME, 'incoming'));
    await expect(dest).toBeVisible();
    await dest.click();
    const paste = async () => {
      await dest.click({ button: 'right' });
      await app.getByRole('menuitem', { name: /^Paste from / }).click();
    };
    const duplicate = app.getByRole('dialog', { name: 'Two selected items have the same name' });
    await paste();
    await duplicate.getByText('Cancel', { exact: true }).click();
    await expect(duplicate).toHaveCount(0);
    expect((await sshd.user('ls -A incoming')).trim()).toBe('');
    await paste();
    await duplicate.getByRole('button', { name: 'Skip item 2' }).click();
    await expect(row(join(HOME, 'incoming', 'report.txt'))).toBeVisible();
    expect(await sshd.user('cat incoming/report.txt')).toBe('first');
    // Retry through the original clipboard event. Only the remaining
    // source should participate, even though the original event lists both.
    const handled = await tree.evaluate((el, entries) => {
      const data = new DataTransfer();
      for (const [type, value] of entries) data.setData(type, value);
      return !el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    }, payload);
    expect(handled).toBe(true);
    const existing = app.getByRole('dialog', { name: 'Replace or keep both?' });
    await existing.getByRole('button', { name: 'Keep Both' }).click();
    await expect(row(join(HOME, 'incoming', 'report-1.txt'))).toBeVisible();
    expect(await sshd.user('cat incoming/report-1.txt')).toBe('second');
    expect((await sshd.user('ls -A incoming | sort')).trim().split('\n')).toEqual(['report-1.txt', 'report.txt']);
    for (const name of ['first', 'second']) expect(readFileSync(join(instance.work, name, 'report.txt'), 'utf8')).toBe(name);
    await dest.click({ button: 'right' });
    await expect(app.getByRole('menuitem', { name: /^Paste from / })).toHaveCount(0);
  } finally {
    remoteTerm.close();
  }
});
