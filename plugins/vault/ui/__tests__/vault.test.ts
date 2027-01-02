// @vitest-environment jsdom
//
// The variable vault's panel (plugins/vault) against a stand-in for the hub's
// routes: values never come with the list; the lock gate stands before changes,
// reveals and the log, a value is shown only after a confirmed reveal.

import { dispatchInput as type } from '@workspace/ui/testing/input';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';

import { useStore } from '../../../../renderer/src/state/store';
import { useDialog } from '@workspace/ui/dialogState';
import { isItem, useMenu } from '@workspace/ui/contextMenu';
import { t } from '@host/i18n';
import { ApiError, errorText as hostErrorText } from '@host/http';
import { inPanel } from '@test/panel';
import { createIsolatedPlatform, withPlugins } from '@test/plugins';
import { vaultPlugin } from '..';
import { VaultPanel, passStrength } from '../VaultPanel';
import { VaultDialogs } from '../Transfer';
import { SetupGuide } from '../SetupGuide';
import { errorText, isVaultUnlocked, loadVault, unlockVault, useVault, vaultApi, VaultError } from '../api';
import { vaultWork } from '../work';
import { mcpCommand, setupSnippets } from '../setup';

interface Call {
  method: string;
  url: string;
  body?: unknown;
}

const PASS = 'right passphrase';

const flush = () => act(async () => new Promise((r) => setTimeout(r, 0)));

describe('vault', () => {
  withPlugins([vaultPlugin]);
  const ui = withTestRoot();
  let calls: Call[];
  let status: { mode: string; locked: boolean; setup?: boolean };
  /** Holds the next list's answer until released. */
  let hold: Promise<void> | undefined;
  /** Failures to answer with: of the list, unlocking. */
  type Failure = { code: number; error: string };
  let listError: Failure | undefined;
  let unlockError: Failure | undefined;
  let failPut: boolean;
  /** The access log GET log answers. */
  let accessLog: unknown[];
  /** The auto-lock the list says (the setting's). */
  let autoLock: { after: number; setting: number; lockAt?: string };
  let mockVariables: Array<{
    name: string;
    description: string;
    created: string;
    updated: string;
  }>;

  beforeEach(() => {
    calls = [];
    status = { mode: 'passphrase', locked: true };
    hold = undefined;
    listError = unlockError = undefined;
    failPut = false;
    autoLock = { after: 3600, setting: 3600, lockAt: new Date(Date.now() + 59 * 60_000 + 30_000).toISOString() };
    mockVariables = [
      { name: 'GITHUB_TOKEN', description: 'for gh', created: '', updated: '' },
      { name: 'DB_PASS', description: '', created: '', updated: '' },
    ];
    accessLog = [{ time: '2026-01-01T00:00:00Z', m: 'm1', tool: 'get', names: ['GITHUB_TOKEN'], result: 'allowed' }];
    useVault.setState({ status: undefined, variables: [], log: [], error: undefined });
    useStore.setState({ connected: false });
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const json = (v: unknown, code = 200) => new Response(JSON.stringify(v), { status: code });
      const fail = (f: Failure) => json(f.error ? { error: f.error } : {}, f.code);
      if (url === '/api/p/vault' && method === 'GET') {
        if (listError) return fail(listError);
        const snap = { ...status };
        if (hold) await hold;
        return json({
          status: snap,
          autoLock,
          variables: mockVariables.slice(),
        });
      }
      if (url === '/api/p/vault/unlock' && method === 'POST') {
        if (unlockError) return fail(unlockError);
        const b = JSON.parse(String(init!.body));
        if (b.passphrase !== PASS) return json({ error: 'wrong_passphrase' }, 403);
        status = { mode: 'passphrase', locked: false };
        return json({ status });
      }
      if (url === '/api/p/vault/lock' && method === 'POST') {
        status = { mode: 'passphrase', locked: true };
        return json(status);
      }
      if (url === '/api/p/vault/passphrase') {
        status = { mode: 'passphrase', locked: false };
        return json({ status });
      }
      // The lock gate.
      if (status.locked) return json({ error: 'vault_locked' }, 409);
      if (url === '/api/p/vault/log') return json({ log: accessLog });
      if (url.endsWith('/reveal')) return json({ value: 'ghp_secret' });
      if (url.startsWith('/api/p/vault/vars/') && method === 'PUT') return failPut ? json({ error: 'failed' }, 500) : json({});
      return json({ error: 'not_found' }, 404);
    });
  });
  afterEach(() => {
    ui.unmount();
    vi.unstubAllGlobals();
  });

  /** A variable's row of the kit's list. */
  const row = (name: string) => ui.host.querySelector<HTMLElement>(`[role="row"][data-sel-id="${name}"]`)!;
  const off = (el: Element | null) => el?.getAttribute('aria-disabled') === 'true';

  const unlock = async (passphrase = PASS) => {
    const field = ui.host.querySelector<HTMLInputElement>(`.vault-gate input[aria-label="${t('vault.passphrase')}"]`)!;
    await act(async () => type(field, passphrase));
    await act(async () => ui.host.querySelector<HTMLButtonElement>('.vault-gate button[type="submit"]')!.click());
    await flush();
  };

  it('lists variables without values; behind the lock gate reveals one after confirming', async () => {
    await ui.renderAsync(inPanel(VaultPanel));
    await flush();
    const names = [...ui.host.querySelectorAll<HTMLElement>('.vault-row')].map((r) => r.dataset.name);
    expect(names).toEqual(['GITHUB_TOKEN', 'DB_PASS']);
    expect(ui.host.textContent).not.toContain('ghp_secret');
    // Locked: nothing can be revealed, edited or added.
    expect(off(ui.host.querySelector('[data-action="reveal"]'))).toBe(true);
    expect(off(ui.host.querySelector('[data-action="edit"]'))).toBe(true);
    expect(off(ui.host.querySelector(`button[aria-label="${t('vault.add')}"]`))).toBe(true);
    await unlock('wrong one');
    expect(ui.host.querySelector('.vault-gate .callout.error')?.textContent).toBe(t('vault.error.wrong_passphrase'));
    await unlock();
    expect(isVaultUnlocked(useVault.getState().status)).toBe(true);

    const reveal = row('GITHUB_TOKEN').querySelector<HTMLButtonElement>('[data-action="reveal"]')!;
    await act(async () => reveal.click());
    // Nothing is fetched before the confirmation.
    expect(calls.some((c) => c.url.endsWith('/reveal'))).toBe(false);
    const dlg = useDialog.getState().current;
    expect(dlg?.kind).toBe('confirm');
    await act(async () => {
      if (dlg?.kind === 'confirm') dlg.resolve(true);
    });
    await flush();
    const call = calls.find((c) => c.url.endsWith('/reveal'));
    expect(call).toMatchObject({ method: 'POST' });
    expect(ui.host.querySelector('.vault-value')?.textContent).toContain('ghp_secret');

    // Search narrows the list.
    await act(async () => type(ui.host.querySelector<HTMLInputElement>('input[type="search"]')!, 'db'));
    expect([...ui.host.querySelectorAll<HTMLElement>('.vault-row')].map((r) => r.dataset.name)).toEqual(['DB_PASS']);
  });

  it('names its tabs, and gives its rows and its empty space their menus; Copy Value copies after asking', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await ui.renderAsync(inPanel(VaultPanel));
    await flush();
    // The tabs have their names, the counted ones their counts.
    const tabs = [...ui.host.querySelectorAll<HTMLElement>('.ui-panel-tabs [role="tab"]')];
    expect(tabs.map((x) => x.querySelector('.ui-panel-tab-label')?.textContent)).toEqual([
      t('vault.tab.variables'),
      t('vault.tab.presets'),
      t('vault.tab.log'),
      t('vault.tab.connect'),
    ]);
    expect(tabs.map((x) => x.querySelector('.ui-panel-tab-badge')?.textContent ?? null)).toEqual(['2', '0', null, null]);
    // No lone Select All: it is the selection bar's, once Select is on.
    expect(ui.host.querySelector('[data-select-all]')).toBeNull();
    expect(ui.host.querySelector('input[type="checkbox"]')).toBeNull();
    const menuOf = (el: Element) => {
      act(() => void el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
      return (useMenu.getState().menu?.entries ?? []).filter(isItem);
    };
    // Locked: what needs an unlocked vault says why.
    const locked = menuOf(row('GITHUB_TOKEN'));
    expect(locked.find((i) => i.label === t('vault.copyValue'))?.disabledReason).toEqual({ text: t('vault.needSession') });
    act(() => useMenu.setState({ menu: undefined }));
    await unlock();
    const items = menuOf(row('GITHUB_TOKEN'));
    expect(items.map((i) => i.label)).toEqual([
      t('vault.copyValue'),
      t('vault.reveal'),
      t('vault.editMenu'),
      t('vault.rename'),
      t('vault.bulk.group'),
      t('vault.delete'),
      t('ui.selection.select'),
    ]);
    // Moving needs a group to move to.
    expect(items.find((i) => i.label === t('vault.bulk.group'))?.disabled).toBe(true);
    act(() => useMenu.setState({ menu: undefined }));
    await act(async () => items[0].run!());
    const ask = useDialog.getState().current;
    expect(ask).toMatchObject({ kind: 'confirm', title: t('vault.copyValueTitle') });
    await act(async () => {
      if (ask?.kind === 'confirm') ask.resolve(true);
    });
    await flush();
    expect(writeText).toHaveBeenCalledWith('ghp_secret');
    // Copied, not shown.
    expect(ui.host.querySelector('.vault-value')).toBeNull();
    // The empty space's menu: add, a group, import, export.
    const blank = menuOf(ui.host.querySelector('.vault-list [data-collection-rows]')!);
    expect(blank.map((i) => i.label)).toEqual([t('vault.add'), t('vault.group.add'), t('vault.import.open'), t('vault.export.open')]);
    act(() => useMenu.setState({ menu: undefined }));
    delete (navigator as { clipboard?: unknown }).clipboard;
  });

  it('adds a variable with its value and description', async () => {
    await ui.renderAsync(inPanel(VaultPanel));
    await flush();
    await unlock();
    await act(async () => ui.host.querySelector<HTMLButtonElement>(`button[aria-label="${t('vault.add')}"]`)!.click());
    const form = document.querySelector<HTMLFormElement>('.vault-editor')!;
    const [name, value] = [...form.querySelectorAll<HTMLInputElement>('input.input')];
    await act(async () => {
      type(name, 'OPENAI_API_KEY');
      type(form.querySelector('textarea')!, 'OpenAI');
      type(value, 'sk-1');
    });
    expect(value.type).toBe('password');
    await act(async () => form.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    await flush();
    const put = calls.find((c) => c.method === 'PUT');
    expect(put).toMatchObject({ url: '/api/p/vault/vars/OPENAI_API_KEY' });
    expect(put?.body).toEqual({ description: 'OpenAI', value: 'sk-1' });
    expect(document.querySelector('.vault-editor')).toBeNull();
  });

  it('renames a variable and saves what else changed in one call', async () => {
    await ui.renderAsync(inPanel(VaultPanel));
    await flush();
    await unlock();
    await act(async () => row('DB_PASS').querySelector<HTMLButtonElement>('[data-action="edit"]')!.click());
    const form = document.querySelector<HTMLFormElement>('.vault-editor')!;
    const name = form.querySelector<HTMLInputElement>('input.input')!;
    await act(async () => type(name, 'DATABASE_PASSWORD'));
    // The first save fails: nothing changed, and the same save is tried again.
    failPut = true;
    await act(async () => form.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    await flush();
    expect(form.querySelector('.callout.error')?.textContent).toBe(t('vault.error.failed'));
    failPut = false;
    await act(async () => form.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    await flush();
    expect(calls.some((c) => c.url.endsWith('/rename'))).toBe(false);
    const puts = calls.filter((c) => c.method === 'PUT');
    expect(puts).toHaveLength(2);
    for (const put of puts) {
      expect(put.url).toBe('/api/p/vault/vars/DB_PASS');
      // No new value was typed: none is sent.
      expect(put.body).not.toHaveProperty('value');
      expect(put.body).toMatchObject({ to: 'DATABASE_PASSWORD' });
    }
    expect(document.querySelector('.vault-editor')).toBeNull();
  });

  it('says why the vault did not load, and loads it again on retry', async () => {
    listError = { code: 503, error: 'version' };
    await ui.renderAsync(inPanel(VaultPanel));
    await flush();
    expect(ui.host.querySelector('[data-error="version"]')?.textContent).toContain(t('vault.error.version'));
    listError = { code: 503, error: 'invalid' };
    await act(async () => ui.host.querySelector<HTMLButtonElement>('.vault-load-error button')!.click());
    await flush();
    expect(ui.host.querySelector('[data-error="invalid"]')?.textContent).toContain(t('vault.load.invalid'));
    // Anything else (the hub unreachable) says so too, with the retry.
    listError = { code: 502, error: '' };
    await act(async () => ui.host.querySelector<HTMLButtonElement>('.vault-load-error button')!.click());
    await flush();
    expect(ui.host.querySelector('.vault-load-error')?.textContent).toContain(t('vault.load.failed'));
    listError = undefined;
    await act(async () => ui.host.querySelector<HTMLButtonElement>('.vault-load-error button')!.click());
    await flush();
    expect(ui.host.querySelector('.vault-load-error')).toBeNull();
    expect([...ui.host.querySelectorAll<HTMLElement>('.vault-row')].map((r) => r.dataset.name)).toEqual(['GITHUB_TOKEN', 'DB_PASS']);
    // A hub that keeps no file says that, without a retry.
    listError = { code: 503, error: 'unavailable' };
    await act(async () => void loadVault());
    await flush();
    expect(ui.host.textContent).toContain(t('vault.unavailable'));
    expect(ui.host.querySelector('[data-sel-id]')).toBeNull();
  });

  it('loads the vault again when the connection to the hub comes back', async () => {
    useStore.setState({ connected: true });
    await ui.renderAsync(createElement('div', null, inPanel(VaultPanel), createElement(VaultDialogs)));
    await flush();
    await unlock();
    expect(isVaultUnlocked(useVault.getState().status)).toBe(true);
    act(() => useStore.setState({ connected: false }));
    // The hub restarted meanwhile: the vault is locked again.
    status = { mode: 'passphrase', locked: true };
    calls = [];
    act(() => useStore.setState({ connected: true }));
    await flush();
    expect(calls.map((c) => c.url)).toContain('/api/p/vault');
    expect(isVaultUnlocked(useVault.getState().status)).toBe(false);
    expect(ui.host.querySelector('[data-vault-gate="locked"]')?.getAttribute('aria-label')).toBe(t('vault.gate.unlock.title'));
  });

  it('tells a check that waits for another from wrong passphrases', async () => {
    await ui.renderAsync(inPanel(VaultPanel));
    await flush();
    unlockError = { code: 429, error: 'busy' };
    await unlock();
    expect(ui.host.querySelector('.vault-gate .callout.error')?.textContent).toBe(t('vault.error.busy'));
    unlockError = { code: 429, error: 'wait' };
    await unlock();
    expect(ui.host.querySelector('.vault-gate .callout.error')?.textContent).toBe(t('vault.error.wait'));
    expect(t('vault.error.busy')).not.toBe(t('vault.error.wait'));
    // A key that cannot be kept in locked memory says so, not "could not".
    unlockError = { code: 503, error: 'memory' };
    await unlock();
    expect(ui.host.querySelector('.vault-gate .callout.error')?.textContent).toBe(t('vault.error.memory'));
    expect(t('vault.error.memory')).not.toBe(t('vault.error.failed'));
  });

  it('shows no auto-lock countdown or time of its own in the unlocked bar', async () => {
    await ui.renderAsync(inPanel(VaultPanel));
    await flush();
    await unlock();
    // One thin bar: Unlocked, and Lock.
    const bar = ui.host.querySelector<HTMLElement>('[data-vault-gate="unlocked"]')!;
    expect(bar).not.toBeNull();
    expect(bar.textContent).toContain(t('vault.unlocked'));
    expect(bar.querySelector('.vault-autolock')).toBeNull();
    expect([...bar.querySelectorAll('button')].map((b) => b.textContent)).toEqual([t('vault.lock')]);
    expect(bar.textContent).not.toMatch(/\d+:\d\d/);
    expect(calls.some((c) => c.url === '/api/p/vault/autolock')).toBe(false);
    // Changing the passphrase and the vault's settings are in the panel's "⋯".
    await act(async () => ui.host.querySelector<HTMLButtonElement>('.ui-panel-header [data-action-more]')!.click());
    const menu = (useMenu.getState().menu?.entries ?? []).filter(isItem).map((i) => i.label);
    expect(menu).toEqual(expect.arrayContaining([t('vault.add'), t('vault.changePassphrase'), t('vault.lock'), t('vault.settings')]));
    const change = (useMenu.getState().menu?.entries ?? []).filter(isItem).find((i) => i.label === t('vault.changePassphrase'))!;
    await act(async () => change.run?.());
    expect(ui.host.querySelector('[data-gate="change"]')).not.toBeNull();
  });

  it('creates the passphrase of a new vault', async () => {
    status = { mode: '', locked: false, setup: true };
    await ui.renderAsync(inPanel(VaultPanel));
    await flush();
    expect(ui.host.querySelector('.vault-gate')?.textContent).toContain(t('vault.gate.create.title'));
    const [pass, repeat] = [...ui.host.querySelectorAll<HTMLInputElement>('.vault-gate input[type="password"]')];
    await act(async () => {
      type(pass, 'a good long phrase');
      type(repeat, 'a different phrase');
    });
    await act(async () => ui.host.querySelector<HTMLButtonElement>('.vault-gate button[type="submit"]')!.click());
    expect(ui.host.querySelector('.vault-gate .callout.error')?.textContent).toBe(t('vault.error.mismatch'));
    await act(async () => type(repeat, 'a good long phrase'));
    await act(async () => ui.host.querySelector<HTMLButtonElement>('.vault-gate button[type="submit"]')!.click());
    await flush();
    expect(calls.find((c) => c.url === '/api/p/vault/passphrase')?.body).toEqual({ passphrase: 'a good long phrase' });
    expect(isVaultUnlocked(useVault.getState().status)).toBe(true);
    expect(passStrength('short')).toBe(0);
    expect(passStrength('longerone')).toBe(1);
    expect(passStrength('longer one')).toBe(2);
    expect(passStrength('Longer One 12!')).toBe(4);
  });

  // A load that crossed the unlock (its answer, from while locked, comes
  // after the unlock finished) does not overwrite the unlocked state.
  it('keeps an unlock a stale load says nothing of', async () => {
    let release!: () => void;
    hold = new Promise((r) => (release = r));
    const load = loadVault();
    hold = undefined;
    await unlockVault(PASS);
    release();
    await load;
    expect(isVaultUnlocked(useVault.getState().status)).toBe(true);
    expect(await vaultApi.reveal('GITHUB_TOKEN')).toEqual({ value: 'ghp_secret' });
  });

  it('shows who asked: the process chain the agent saw, the directory, a page', async () => {
    useStore.setState({ machines: { m1: { label: 'gpu-box' } } as never });
    const chain = [
      { pid: 4242, name: 'veldr-mcp' },
      { pid: 4200, name: 'claude' },
    ];
    accessLog = [
      { id: 3, time: '2026-01-02T10:00:00Z', m: '', tool: 'reveal', names: ['GITHUB_TOKEN'], remote: '127.0.0.1:5555', result: 'revealed' },
      { id: 2, time: '2026-01-02T09:00:00Z', m: 'm1', tool: 'get', names: ['NOPE'], result: 'cancelled', count: 3 },
      {
        id: 1,
        time: '2026-01-02T08:00:00Z',
        m: 'm1',
        tool: 'env',
        names: ['A'],
        client: 'claude',
        cwd: '/srv/app',
        process: chain,
        result: 'allowed',
      },
    ];
    await ui.renderAsync(inPanel(VaultPanel));
    await flush();
    await act(async () => ui.host.querySelector<HTMLButtonElement>('[role="tab"][data-value="log"]')!.click());
    // While locked the log is not asked for.
    expect(calls.some((c) => c.url === '/api/p/vault/log')).toBe(false);
    expect(ui.host.querySelector('.vault-entry')).toBeNull();
    expect(ui.host.textContent).toContain(t('vault.log.needsSession'));
    await act(async () => unlockVault(PASS));
    await flush();
    expect(calls.some((c) => c.url === '/api/p/vault/log')).toBe(true);
    const entries = [...ui.host.querySelectorAll<HTMLElement>('.vault-entry')];
    expect(entries.map((e) => e.dataset.result)).toEqual(['revealed', 'cancelled', 'allowed']);
    expect(entries[0].textContent).toContain(t('vault.log.page'));
    expect(entries[0].textContent).toContain('127.0.0.1:5555');
    expect(entries[0].textContent).toContain(t('vault.result.revealed'));
    expect(entries[1].textContent).toContain(t('vault.log.count', { count: 3 }));
    expect(entries[2].textContent).toContain('/srv/app');
    expect(entries[2].querySelector('[data-process]')?.textContent).toBe('veldr-mcp (4242) ← claude (4200)');
    // The machine opens its settings; a name shows its variable on the
    // Variables tab, found by its name; an entry's menu filters by its machine.
    await act(async () => [...entries[2].querySelectorAll<HTMLButtonElement>('.vault-entry-who button.link')][0]!.click());
    expect(useStore.getState().settingsTab?.view).toEqual({ machine: 'm1' });
    await act(async () => void entries[1].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    const items = (useMenu.getState().menu?.entries ?? []).filter(isItem);
    expect(items.map((i) => i.label)).toEqual([t('vault.log.copyNames'), t('vault.log.copyEntry'), t('vault.log.onlyMachine')]);
    await act(async () => entries[2].querySelector<HTMLButtonElement>('.vault-entry-names button.link')!.click());
    expect(ui.host.querySelector('[role="tab"][data-value="variables"]')?.getAttribute('aria-selected')).toBe('true');
    expect(ui.host.querySelector<HTMLInputElement>('.ui-panel-header-filter')?.value).toBe('A');
    await act(async () => ui.host.querySelector<HTMLButtonElement>('[role="tab"][data-value="log"]')!.click());
    // Pages are a choice of the machine filter.
    const filter = ui.host.querySelector<HTMLButtonElement>(`.picker-button[aria-label="${t('vault.log.machine')}"]`)!;
    expect(filter.textContent).toBe(t('vault.log.allMachines'));
    await act(async () => filter.click());
    const options = [...document.querySelectorAll<HTMLElement>('.picker-row')];
    expect(options.map((o) => o.textContent)).toEqual([t('vault.log.allMachines'), t('vault.log.page'), 'gpu-box']);
    // Pages alone.
    await act(async () => options[1].click());
    expect([...ui.host.querySelectorAll<HTMLElement>('.vault-entry')].map((e) => e.dataset.result)).toEqual(['revealed']);
  });

  it('copies a variable’s name, not its value, while locked', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await ui.renderAsync(inPanel(VaultPanel));
    await flush();
    const button = row('GITHUB_TOKEN').querySelector<HTMLButtonElement>('.vault-row-head [data-action="copy-name"]')!;
    expect(button.getAttribute('aria-label')).toBe(t('vault.copyName'));
    await act(async () => button.click());
    expect(writeText).toHaveBeenCalledWith('GITHUB_TOKEN');
    expect(calls.some((c) => c.url.endsWith('/reveal'))).toBe(false);
    delete (navigator as { clipboard?: unknown }).clipboard;
  });

  it('says what the local machine may read in its setup', async () => {
    useStore.setState({ machines: { local: { label: 'This Mac', kind: 'local' } } as never, order: ['local'] });
    await ui.renderAsync(createElement(SetupGuide));
    expect(ui.host.querySelector('[data-note="local"]')?.textContent).toBe(t('vault.localNote'));

    // Defaults to the currently active machine instead of always picking order[0].
    await act(async () => {
      useStore.setState({
        machines: {
          local: { id: 'local', label: 'This Mac', kind: 'local', info: { home: '/Users/me', data_dir: '/Users/me/.veldr' } },
          gpu: { id: 'gpu', label: 'GPU Box', kind: 'ssh', info: { home: '/home/gpu', data_dir: '/home/gpu/.veldr' } },
        } as never,
        order: ['local', 'gpu'],
        machineId: 'gpu',
      });
      ui.draw(createElement(SetupGuide));
    });
    expect(ui.host.querySelector('[data-snippet="claude"]')?.textContent).toContain('/home/gpu/.veldr/bin/veldr-mcp');
    expect(ui.host.querySelector('[data-note="local"]')).toBeNull();
  });

  it('gives each machine its setup', () => {
    expect(mcpCommand({ home: '/home/u', data_dir: '/home/u/.x-dev' })).toBe('/home/u/.x-dev/bin/veldr-mcp');
    expect(mcpCommand({ home: '/Users/me' })).toBe('/Users/me/.veldr/bin/veldr-mcp');
    const s = setupSnippets({ home: '/home/u', data_dir: '/home/u/.veldr' });
    expect(s.claude).toBe('claude mcp add --scope user veldr-vault -- /home/u/.veldr/bin/veldr-mcp');
    expect(s.codex).toBe('[mcp_servers.veldr-vault]\ncommand = "/home/u/.veldr/bin/veldr-mcp"');
    expect(JSON.parse(s.json)).toEqual({
      mcpServers: { 'veldr-vault': { command: '/home/u/.veldr/bin/veldr-mcp', args: [] } },
    });
    expect(setupSnippets({ home: '/home/a b' }).claude).toContain("'/home/a b/.veldr/bin/veldr-mcp'");
  });

  it('keeps variable names separate and hides raw failures across the app', () => {
    const locked = new VaultError('vault_locked');
    expect(locked).toBeInstanceOf(ApiError);
    expect([locked.code, locked.message, locked.variable]).toEqual(['vault_locked', 'vault_locked', undefined]);
    expect(new VaultError('invalid', 'bad', 'A').variable).toBe('A');
    const unknown = new VaultError('no_such_code', 'secret detail');
    expect(hostErrorText(unknown)).toBe(t('vault.error.failed'));
    for (const e of [unknown, new Error('plain'), new VaultError('failed')]) expect(errorText(e)).toBe(t('vault.error.failed'));
  });

  it('maps overloaded server error codes to distinct localized messages by their subject', () => {
    const e = (code: string, subject?: string) => new VaultError(code, 'the hub’s words', undefined, subject);
    expect(errorText(e('busy'))).toBe(t('vault.error.busy'));
    expect(errorText(e('busy', 'file'))).toBe(t('vault.error.file_busy'));
    expect(errorText(e('full'))).toBe(t('vault.error.full'));
    expect(errorText(e('full', 'group'))).toBe(t('vault.error.full_groups'));
    expect(errorText(e('full', 'preset'))).toBe(t('vault.error.full_presets'));
    expect(errorText(e('full', 'workspace_link'))).toBe(t('vault.error.full_links'));
    expect(errorText(e('not_found'))).toBe(t('vault.error.not_found'));
    expect(errorText(e('not_found', 'group'))).toBe(t('vault.error.group_not_found'));
    expect(errorText(e('not_found', 'preset'))).toBe(t('vault.error.preset_not_found'));
    expect(errorText(e('not_found', 'authenticator'))).toBe(t('vault.error.authenticator_not_found'));
    expect(errorText(e('exists'))).toBe(t('vault.error.exists'));
    expect(errorText(e('exists', 'group'))).toBe(t('vault.error.group_exists'));
    expect(errorText(e('exists', 'preset'))).toBe(t('vault.error.preset_exists'));
    // The message says nothing: a subject the code has no text for is the code's.
    expect(errorText(new VaultError('full', 'too many groups'))).toBe(t('vault.error.full'));
    expect(errorText(e('exists', 'nonsense'))).toBe(t('vault.error.exists'));
  });

  it('prevents an earlier slow loadVault() from overwriting a newer loadVault()', async () => {
    let releaseFirst!: () => void;
    hold = new Promise((r) => (releaseFirst = r));
    const first = loadVault();
    hold = undefined;
    // Newer load sees an updated variable list.
    mockVariables.push({ name: 'NEW_VAR', description: '', created: '', updated: '' });
    await loadVault();
    expect(useVault.getState().variables.map((v) => v.name)).toContain('NEW_VAR');
    // Stale first load now resolves with old snapshot -> must be discarded.
    mockVariables.pop();
    releaseFirst();
    await first;
    expect(useVault.getState().variables.map((v) => v.name)).toContain('NEW_VAR');
  });

  it('shows LoadingState while initial vault status is loading', async () => {
    let release!: () => void;
    hold = new Promise((r) => (release = r));
    useVault.setState({ status: undefined, error: undefined });
    await ui.renderAsync(inPanel(VaultPanel));
    expect(ui.host.querySelector('.ui-loading')).not.toBeNull();
    hold = undefined;
    release();
    await flush();
  });

  it('deactivating the vault plugin aborts in-flight loads and resets client vault state', async () => {
    const platform = createIsolatedPlatform();
    try {
      platform.host.register(vaultPlugin);
      await platform.host.activate('vault');

      await loadVault();
      expect(useVault.getState().loaded).toBe(true);
      expect(useVault.getState().variables.map((v) => v.name)).toEqual(['GITHUB_TOKEN', 'DB_PASS']);

      // Start an in-flight load, then deactivate before it completes.
      let release!: () => void;
      hold = new Promise((r) => (release = r));
      const pending = loadVault();
      await platform.host.deactivate('vault');

      expect(useVault.getState().loaded).toBe(false);
      expect(useVault.getState().status).toBeUndefined();
      expect(useVault.getState().variables).toEqual([]);
      expect(useVault.getState().guard).toBeUndefined();
      expect(useVault.getState().log).toEqual([]);

      // When the aborted load settles, it must not repopulate vault state.
      hold = undefined;
      release();
      await pending;
      expect(useVault.getState().loaded).toBe(false);
      expect(useVault.getState().variables).toEqual([]);
    } finally {
      platform.dispose();
    }
  });

  it('never caches revealed plaintext in vaultWork, clears on lock/unmount, discards late reveals, and toasts post-unmount failures', async () => {
    useStore.setState({ toasts: [] });
    await ui.renderAsync(inPanel(VaultPanel));
    await flush();
    await unlock();

    // Reveal GITHUB_TOKEN while mounted and unlocked: vaultWork NEVER caches plaintext.
    const revealBtn = () => row('GITHUB_TOKEN').querySelector<HTMLButtonElement>('[data-action="reveal"]')!;
    await act(async () => revealBtn().click());
    const ask1 = useDialog.getState().current;
    await act(async () => {
      if (ask1?.kind === 'confirm') ask1.resolve(true);
    });
    await flush();
    expect(ui.host.querySelector('.vault-value')?.textContent).toContain('ghp_secret');
    expect(vaultWork.get('vars:release:reveal:GITHUB_TOKEN')).toBeUndefined();
    expect(vaultWork.getState()).toEqual({});
    expect(JSON.stringify(vaultWork.getState())).not.toContain('ghp_secret');

    // Locking the vault clears revealed values immediately.
    await act(async () => {
      useVault.setState((s) => ({ status: s.status ? { ...s.status, locked: true } : undefined }));
    });
    expect(ui.host.querySelector('.vault-value')).toBeNull();

    // Unlock again and start a reveal that settles AFTER the vault locks -> plaintext discarded.
    await act(async () => {
      useVault.setState((s) => ({ status: s.status ? { ...s.status, locked: false } : undefined }));
    });
    let resolveLateLock!: (v: { value: string }) => void;
    const revealSpy = vi.spyOn(vaultApi, 'reveal').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLateLock = resolve;
        }),
    );
    await act(async () => revealBtn().click());
    const ask2 = useDialog.getState().current;
    await act(async () => {
      if (ask2?.kind === 'confirm') ask2.resolve(true);
    });
    await flush();
    expect(vaultWork.isRunning('vars:release:reveal:GITHUB_TOKEN')).toBe(true);
    expect(JSON.stringify(vaultWork.getState())).not.toContain('ghp_late_lock');
    // Lock before reveal settles.
    await act(async () => {
      useVault.setState((s) => ({ status: s.status ? { ...s.status, locked: true } : undefined }));
    });
    await act(async () => resolveLateLock({ value: 'ghp_late_lock' }));
    await flush();
    expect(ui.host.querySelector('.vault-value')).toBeNull();
    expect(vaultWork.get('vars:release:reveal:GITHUB_TOKEN')).toBeUndefined();
    expect(vaultWork.getState()).toEqual({});

    // Unlock again and start a reveal that settles AFTER VaultPanel unmounts -> plaintext discarded.
    await act(async () => {
      useVault.setState((s) => ({ status: s.status ? { ...s.status, locked: false } : undefined }));
    });
    let resolveLateUnmount!: (v: { value: string }) => void;
    revealSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLateUnmount = resolve;
        }),
    );
    await act(async () => revealBtn().click());
    const ask3 = useDialog.getState().current;
    await act(async () => {
      if (ask3?.kind === 'confirm') ask3.resolve(true);
    });
    await flush();
    ui.unmount();
    await act(async () => resolveLateUnmount({ value: 'ghp_late_unmount' }));
    await flush();
    expect(vaultWork.get('vars:release:reveal:GITHUB_TOKEN')).toBeUndefined();
    expect(vaultWork.getState()).toEqual({});

    // Remounting shows no cached secret value.
    await ui.renderAsync(inPanel(VaultPanel));
    await flush();
    expect(ui.host.querySelector('.vault-value')).toBeNull();

    // A reveal failure after unmount surfaces a localized toast with NO secret text.
    let rejectReveal!: (err: unknown) => void;
    revealSpy.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectReveal = reject;
        }),
    );
    useStore.setState({ toasts: [] });
    await act(async () => revealBtn().click());
    const ask4 = useDialog.getState().current;
    await act(async () => {
      if (ask4?.kind === 'confirm') ask4.resolve(true);
    });
    await flush();
    ui.unmount();
    await act(async () => rejectReveal(new VaultError('vault_locked', 'NEVER_LEAK_SECRET')));
    await flush();
    expect(useStore.getState().toasts).toContainEqual(expect.objectContaining({ msg: t('vault.error.vault_locked'), kind: 'error' }));
    expect(JSON.stringify(useStore.getState().toasts)).not.toContain('NEVER_LEAK_SECRET');
    expect(vaultWork.getState()).toEqual({});
    revealSpy.mockRestore();
  });

  it('surfaces unlock and variable delete errors via global toast when VaultPanel unmounts mid-flight', async () => {
    useStore.setState({ toasts: [] });
    await ui.renderAsync(inPanel(VaultPanel));
    await flush();

    // Unlock fails after VaultPanel unmounts -> error toast fires.
    let rejectUnlock!: (err: unknown) => void;
    const unlockSpy = vi.spyOn(vaultApi, 'unlock').mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectUnlock = reject;
        }),
    );
    const field = ui.host.querySelector<HTMLInputElement>(`.vault-gate input[aria-label="${t('vault.passphrase')}"]`)!;
    await act(async () => type(field, 'bad-pass'));
    await act(async () => ui.host.querySelector<HTMLButtonElement>('.vault-gate button[type="submit"]')!.click());
    await flush();
    expect(vaultWork.isRunning('gate:unlock')).toBe(true);
    ui.unmount();
    await act(async () => rejectUnlock(new VaultError('wrong_passphrase')));
    await flush();
    expect(useStore.getState().toasts).toContainEqual(expect.objectContaining({ msg: t('vault.error.wrong_passphrase'), kind: 'error' }));
    expect(vaultWork.getState()).toEqual({});
    unlockSpy.mockRestore();

    // Variable delete fails after VaultPanel unmounts -> error toast fires.
    useStore.setState({ toasts: [] });
    await ui.renderAsync(inPanel(VaultPanel));
    await flush();
    await unlock();
    let rejectDelete!: (err: unknown) => void;
    const deleteSpy = vi.spyOn(vaultApi, 'removeMany').mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectDelete = reject;
        }),
    );
    await act(async () => void row('GITHUB_TOKEN').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    const delItem = (useMenu.getState().menu?.entries ?? []).filter(isItem).find((i) => i.label === t('vault.delete'))!;
    act(() => useMenu.setState({ menu: undefined }));
    await act(async () => delItem.run!());
    const ask = useDialog.getState().current;
    await act(async () => {
      if (ask?.kind === 'confirm') ask.resolve(true);
    });
    await flush();
    expect(vaultWork.isRunning('vars:remove')).toBe(true);
    ui.unmount();
    await act(async () => rejectDelete(new VaultError('failed')));
    await flush();
    expect(useStore.getState().toasts).toContainEqual(expect.objectContaining({ msg: t('vault.error.failed'), kind: 'error' }));
    expect(vaultWork.getState()).toEqual({});
    deleteSpy.mockRestore();
  });
});
