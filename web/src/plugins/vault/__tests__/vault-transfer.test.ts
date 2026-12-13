// @vitest-environment jsdom
//
// The vault's export and import dialogs and the variable list's choice
// (plugins/vault) against a stand-in for the hub: the hub builds the
// export file and reads an import, so the page sends passphrases and the
// file's text and never gets a value; an export asks for the vault's
// passphrase again; an import previews, takes a choice per variable and
// imports in one call; chosen variables are exported, deleted or given
// other machines together.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { useStore } from '../../../state/store';
import { useDialog } from '../../../dialog';
import { t } from '../../../i18n';
import { APP_SLUG } from '../../../brand';
import { withPlugins } from '../../../__tests__/fixtures';
import { inPanel } from '../../../__tests__/inPanel';
import { VaultPanel } from '../VaultPanel';
import { VaultDialogs } from '../Transfer';
import { endSession, loadVault, openSession, useVault } from '../api';
import { openVaultExport, openVaultImport, vaultPlugin } from '..';
import { VaultSettingsExtra } from '../SettingsExtra';
import { useVaultDialog } from '../dialogs';

interface Call {
  method: string;
  url: string;
  token?: string;
  body?: Record<string, unknown>;
}

const PASS = 'right passphrase';
const FILE_PASS = 'a long file phrase';
const TOKEN = 'tok-1';
const FILE = '{"format":"x-vault-export","version":1,"ciphertext":"c2VhbGVk"}';

const flush = () => act(async () => new Promise((r) => setTimeout(r, 0)));

const type = (el: HTMLInputElement, v: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, v);
  el.dispatchEvent(new Event('input', { bubbles: true }));
};

const field = (label: string) =>
  [...document.querySelectorAll<HTMLLabelElement>('.vault-transfer label.vault-field')]
    .find((l) => l.querySelector('span')?.textContent === label)!
    .querySelector('input')!;

const submit = () => document.querySelector<HTMLButtonElement>('.vault-transfer button[type="submit"]')!;

describe('vault files and choices', () => {
  withPlugins([vaultPlugin]);
  let host: HTMLDivElement;
  let root: Root;
  let calls: Call[];
  let saved: { name: string; text: string }[];
  let vaultStatus: { mode: string; locked: boolean; setup?: boolean };

  beforeEach(async () => {
    calls = [];
    saved = [];
    vaultStatus = { mode: 'passphrase', locked: false };
    await endSession().catch(() => undefined);
    useVault.setState({ status: undefined, variables: [], log: [], requests: {}, error: undefined, session: false });
    useVaultDialog.setState({ dialog: undefined });
    useStore.setState({
      viewOnly: false,
      order: ['local', 'gpu'],
      machines: { local: { label: 'This Mac', kind: 'local' }, gpu: { label: 'GPU box' } } as never,
    });
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const token = headers['X-Vault-Session'];
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, token, body });
      const json = (v: unknown, code = 200) => new Response(JSON.stringify(v), { status: code });
      if (url === '/api/p/vault' && method === 'GET')
        return json({
          status: vaultStatus,
          session: token === TOKEN,
          variables: ['A', 'B', 'C', 'D'].map((name) => ({
            name,
            description: '',
            machines: [],
            injectOnly: false,
            created: '',
            updated: '',
          })),
        });
      if (url === '/api/p/vault/log') return json({ log: [] });
      if (url === '/api/p/vault/requests') return json({ requests: [] });
      if (url === '/api/p/vault/session' && method === 'POST')
        return body.passphrase === PASS
          ? json({ session: TOKEN, status: { mode: 'passphrase', locked: false } })
          : json({ error: 'wrong_passphrase' }, 403);
      if (token !== TOKEN) return json({ error: 'vault_session' }, 401);
      if (url === '/api/p/vault/export') {
        if (body.passphrase !== PASS) return json({ error: 'wrong_passphrase' }, 403);
        return new Response(FILE, { status: 200 });
      }
      if (url === '/api/p/vault/import/preview') {
        if (body.passphrase !== FILE_PASS) return json({ error: 'file_passphrase' }, 400);
        return json({
          exported: '2026-01-02T03:04:05Z',
          variables: [
            { name: 'NEW', description: 'new one', injectOnly: false, machines: ['gpu'], unknown: ['m9'], exists: false },
            { name: 'A', description: '', injectOnly: true, machines: ['*'], exists: true },
            { name: 'B', description: '', injectOnly: false, machines: [], exists: true },
            { name: 'bad-name', description: '', injectOnly: false, machines: [], exists: false, invalid: 'invalid_name' },
          ],
          machines: [
            { id: 'gpu', label: 'GPU box', local: false, known: true },
            { id: 'm9', label: 'old server', local: false, known: false },
          ],
        });
      }
      if (url === '/api/p/vault/import') return json({ imported: ['NEW'] });
      if (url === '/api/p/vault/vars/delete' && method === 'POST')
        return body.names.includes('A') ? json({ error: 'failed' }, 500) : json({ deleted: body.names, missing: [] });
      if (url.startsWith('/api/p/vault/vars/') && method === 'PUT' && body.to === 'TAKEN') return json({ error: 'exists' }, 409);
      if (url.startsWith('/api/p/vault/vars/')) return url.endsWith('/C') ? json({ error: 'failed' }, 500) : json({ ok: true });
      return json({ error: 'not_found' }, 404);
    });
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} }));
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      saved.push({ name: this.download, text: this.href });
    });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('exports the chosen variables once the vault’s passphrase is given again', async () => {
    await act(async () => root.render(createElement(VaultDialogs)));
    await act(async () => openVaultExport(['A', 'C']));
    await flush();
    expect(document.querySelector('.vault-transfer')?.getAttribute('aria-label')).toBe(t('vault.export.title'));
    expect([...document.querySelectorAll('[data-chosen] code')].map((c) => c.textContent)).toEqual(['A', 'C']);
    await act(async () => {
      type(field(t('vault.export.passphrase')), PASS);
      type(field(t('vault.export.filePassphrase')), 'too short');
      type(field(t('vault.passphraseRepeat')), 'too short');
    });
    // Twelve characters at least.
    expect(submit().disabled).toBe(true);
    await act(async () => {
      type(field(t('vault.export.filePassphrase')), FILE_PASS);
      type(field(t('vault.passphraseRepeat')), FILE_PASS + '!');
    });
    await act(async () => submit().click());
    expect(document.querySelector('.vault-transfer .callout.error')?.textContent).toBe(t('vault.error.mismatch'));
    await act(async () => type(field(t('vault.passphraseRepeat')), FILE_PASS));
    await act(async () => submit().click());
    await flush();
    // A page without a session opens one first, with the same passphrase.
    const urls = calls.map((c) => c.url);
    expect(urls.indexOf('/api/p/vault/session')).toBeLessThan(urls.indexOf('/api/p/vault/export'));
    const exp = calls.find((c) => c.url === '/api/p/vault/export')!;
    expect(exp).toMatchObject({ method: 'POST', token: TOKEN, body: { passphrase: PASS, filePassphrase: FILE_PASS, names: ['A', 'C'] } });
    expect(saved).toHaveLength(1);
    expect(saved[0].name).toMatch(new RegExp(`^${APP_SLUG}-vault-\\d{4}-\\d\\d-\\d\\d\\.json$`));
    expect(document.querySelector('.vault-transfer')).toBeNull();
  });

  it('exports all when nothing is chosen, and says why it failed', async () => {
    await openSession(PASS);
    await act(async () => root.render(createElement(VaultDialogs)));
    await act(async () => openVaultExport());
    await flush();
    expect(document.querySelector('.vault-transfer [role="radiogroup"]')).toBeNull();
    expect(document.querySelector('.vault-transfer input[type="radio"]')).toBeNull();
    await act(async () => {
      type(field(t('vault.export.passphrase')), 'wrong one');
      type(field(t('vault.export.filePassphrase')), FILE_PASS);
      type(field(t('vault.passphraseRepeat')), FILE_PASS);
    });
    await act(async () => submit().click());
    await flush();
    expect(document.querySelector('.vault-transfer .callout.error')?.textContent).toBe(t('vault.error.wrong_passphrase'));
    expect(calls.find((c) => c.url === '/api/p/vault/export')?.body).toMatchObject({ all: true });
    expect(saved).toHaveLength(0);
  });

  it('previews a file without values, takes a choice per variable and imports in one call', async () => {
    await openSession(PASS);
    await act(async () => root.render(createElement(VaultDialogs)));
    await act(async () => openVaultImport());
    await flush();
    // The page has a session: no vault passphrase is asked.
    expect(document.querySelectorAll('.vault-transfer input[type="password"]')).toHaveLength(1);
    // The file is chosen with the kit's file field: its button, then its name.
    expect(document.querySelector('[data-field="file"] [data-file-choose]')).not.toBeNull();
    const input = document.querySelector<HTMLInputElement>('[data-field="file"] input[type="file"]')!;
    Object.defineProperty(input, 'files', { value: [new File([FILE], 'vault.json', { type: 'application/json' })] });
    await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })));
    await flush();
    await act(async () => type(field(t('vault.import.filePassphrase')), 'wrong phrase'));
    await act(async () => submit().click());
    await flush();
    expect(document.querySelector('.vault-transfer .callout.error')?.textContent).toBe(t('vault.error.file_passphrase'));
    await act(async () => type(field(t('vault.import.filePassphrase')), FILE_PASS));
    await act(async () => submit().click());
    await flush();
    expect(calls.filter((c) => c.url === '/api/p/vault/import/preview').at(-1)?.body).toEqual({ file: FILE, passphrase: FILE_PASS });

    const rows = [...document.querySelectorAll<HTMLElement>('.vault-import-row')];
    expect(rows.map((r) => r.dataset.name)).toEqual(['NEW', 'A', 'B', 'bad-name']);
    const action = (i: number) => rows[i].querySelector<HTMLButtonElement>('.picker-button')!;
    const label = (a: string) => t(`vault.import.action.${a}` as 'vault.import.action.skip');
    const listed = () => [...document.querySelectorAll<HTMLElement>('.picker-row .picker-label')].map((e) => e.textContent);
    const choose = async (button: HTMLButtonElement, a: string) => {
      if (button.getAttribute('aria-expanded') !== 'true') await act(async () => button.click());
      const row = [...document.querySelectorAll<HTMLElement>('.picker-row')].find((r) => r.textContent === label(a))!;
      await act(async () => row.click());
    };
    // New names import, taken ones and invalid ones are skipped at first.
    expect([0, 1, 2, 3].map((i) => action(i).textContent)).toEqual(['import', 'skip', 'skip', 'skip'].map(label));
    await act(async () => action(3).click());
    expect(listed()).toEqual(['skip', 'rename'].map(label));
    await choose(action(3), 'skip');
    expect(rows[0].textContent).toContain('GPU box');
    expect(rows[0].querySelector('[data-unknown]')?.textContent).toContain('old server');
    // Names that exist: overwrite them all; then rename one of them.
    await choose(document.querySelector<HTMLButtonElement>(`.picker-button[aria-label="${t('vault.import.existing')}"]`)!, 'overwrite');
    expect([1, 2].map((i) => action(i).textContent)).toEqual(['overwrite', 'overwrite'].map(label));
    await choose(action(2), 'rename');
    // A taken name is refused before anything is sent.
    const as = rows[2].querySelector<HTMLInputElement>('input.input')!;
    await act(async () => type(as, 'C'));
    expect(rows[2].querySelector('.error')?.textContent).toBe(t('vault.error.exists'));
    expect(submit().disabled).toBe(true);
    await act(async () => type(as, 'B_IMPORTED'));
    expect(submit().textContent).toContain(t('vault.import.button', { n: 3 }));
    await act(async () => submit().click());
    await flush();
    expect(calls.find((c) => c.url === '/api/p/vault/import')?.body).toEqual({
      file: FILE,
      passphrase: FILE_PASS,
      choices: [
        { i: 0, action: 'import' },
        { i: 1, action: 'overwrite' },
        { i: 2, action: 'rename', as: 'B_IMPORTED' },
        { i: 3, action: 'skip' },
      ],
    });
    expect(document.querySelector('.vault-transfer')).toBeNull();
    expect(JSON.stringify(calls)).not.toContain('value');
  });

  // The kit's list: rows by their key, the selection on them, its bar.
  const rowOf = (name: string) => host.querySelector<HTMLElement>(`[role="row"][data-sel-id="${name}"]`)!;
  const chosen = () => [...host.querySelectorAll<HTMLElement>('[role="row"][aria-selected="true"]')].map((r) => r.dataset.selId);
  const count = () => host.querySelector('.ui-selection-count')?.textContent ?? '';
  const click = (el: Element, o: MouseEventInit = {}) =>
    act(async () => void el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...o })));

  it('chooses variables (all, a range with shift) and deletes or changes them together', async () => {
    await openSession(PASS);
    await act(async () => root.render(createElement('div', null, inPanel(VaultPanel), createElement(VaultDialogs))));
    await flush();
    // No lone Select All: the header's Select starts choosing, its bar has Select All.
    expect(host.querySelector('[data-select-all]')).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-select-toggle]')!.click());
    const all = () => host.querySelector<HTMLInputElement>('[data-select-all]')!;
    expect(all().closest('label')?.textContent).toBe(t('ui.selection.all'));
    await click(rowOf('A'));
    await click(rowOf('C'), { shiftKey: true });
    expect(count()).toBe(t('ui.selection.count', { n: 3 }));
    expect(chosen()).toEqual(['A', 'B', 'C']);
    expect(all().indeterminate).toBe(true);
    await act(async () => all().click());
    expect(count()).toBe(t('ui.selection.count', { n: 4 }));
    await act(async () => all().click());
    expect(count()).toBe(t('ui.selection.count', { n: 0 }));

    // Export the chosen.
    await click(rowOf('B'));
    await click(rowOf('D'));
    await act(async () => host.querySelector<HTMLButtonElement>('[data-bulk="export"]')!.click());
    expect(useVaultDialog.getState().dialog).toEqual({ kind: 'export', names: ['B', 'D'] });
    act(() => useVaultDialog.setState({ dialog: undefined }));

    // Who may read them: a form under the button; all machines, one call each.
    await act(async () => host.querySelector<HTMLButtonElement>('[data-bulk="access"]')!.click());
    const form = document.querySelector<HTMLElement>('[data-form="access"]')!;
    expect(form.getAttribute('role')).toBe('dialog');
    await act(async () => form.querySelectorAll<HTMLButtonElement>('[role="radio"]')[2].click());
    await act(async () => form.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    await flush();
    const puts = calls.filter((c) => c.method === 'PUT');
    expect(puts.map((c) => c.url)).toEqual(['/api/p/vault/vars/B', '/api/p/vault/vars/D']);
    for (const p of puts) expect(p.body).toEqual({ machines: ['*'] });
    expect(document.querySelector('[data-form="access"]')).toBeNull();

    // Delete them after one confirmation that says how many and names them: one request.
    await click(rowOf('C'));
    const del = host.querySelector<HTMLButtonElement>('[data-bulk="delete"]')!;
    expect(del.textContent).toContain(t('vault.bulk.deleteConfirm', { n: 3 }));
    await act(async () => del.click());
    const confirm = useDialog.getState().current;
    expect(confirm).toMatchObject({ kind: 'confirm', title: t('vault.bulk.deleteTitle', { n: 3 }), danger: true });
    expect((confirm as { message: string }).message).toContain('B, C, D');
    await act(async () => {
      if (confirm?.kind === 'confirm') confirm.resolve(true);
    });
    await flush();
    expect(calls.filter((c) => c.method === 'DELETE')).toEqual([]);
    expect(calls.filter((c) => c.url === '/api/p/vault/vars/delete').map((c) => c.body)).toEqual([{ names: ['B', 'C', 'D'] }]);
    expect(host.querySelector('.callout.error')).toBeNull();
    expect(count()).toBe(t('ui.selection.count', { n: 0 }));
    // A request that fails is said.
    await click(rowOf('A'));
    await act(async () => host.querySelector<HTMLButtonElement>('[data-bulk="delete"]')!.click());
    const again = useDialog.getState().current;
    await act(async () => {
      if (again?.kind === 'confirm') again.resolve(true);
    });
    await flush();
    expect(host.querySelector('.callout.error')?.textContent).toContain(t('vault.error.failed'));
    // Done ends choosing; the header's tabs come back.
    await act(async () => host.querySelector<HTMLButtonElement>('[data-selection-done]')!.click());
    expect(host.querySelector('[data-select-all]')).toBeNull();
  });

  it('chooses rows with Ctrl- and Shift-clicks, keeps only rows shown, and clears with Escape', async () => {
    await openSession(PASS);
    await act(async () => root.render(createElement('div', null, inPanel(VaultPanel), createElement(VaultDialogs))));
    await flush();
    // A plain click on a row chooses nothing; jsdom is no Mac, so Ctrl toggles.
    await click(rowOf('A'));
    expect(chosen()).toEqual([]);
    await click(rowOf('A'), { ctrlKey: true });
    await click(rowOf('C'), { shiftKey: true });
    expect(chosen()).toEqual(['A', 'B', 'C']);
    await click(rowOf('B'), { ctrlKey: true });
    expect(chosen()).toEqual(['A', 'C']);
    // The keyboard is in the rows now: Ctrl+A takes all, Escape none.
    const rows = host.querySelector<HTMLElement>('.vault-list [role="grid"]')!;
    expect(document.activeElement).toBe(rows);
    const key = (k: string, o: KeyboardEventInit = {}) =>
      act(
        async () =>
          void document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...o })),
      );
    await key('a', { ctrlKey: true });
    expect(chosen()).toEqual(['A', 'B', 'C', 'D']);
    // A row the filter hides leaves the choice.
    const search = host.querySelector<HTMLInputElement>('.ui-panel-header-filter')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'b');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(count()).toBe(t('ui.selection.count', { n: 1 }));
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, '');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(chosen()).toEqual(['B']);
    rows.focus();
    await key('Escape');
    expect(chosen()).toEqual([]);
    // Delete asks once for the chosen rows.
    await click(rowOf('B'), { ctrlKey: true });
    await click(rowOf('D'), { ctrlKey: true });
    await key('Delete');
    expect(useDialog.getState().current).toMatchObject({ kind: 'confirm', title: t('vault.bulk.deleteTitle', { n: 2 }) });
    await act(async () => {
      const c = useDialog.getState().current;
      if (c?.kind === 'confirm') c.resolve(false);
    });
    expect(calls.filter((c) => c.url === '/api/p/vault/vars/delete')).toEqual([]);
  });

  it('renames a variable in its row: a double click on the name; a bad or taken name keeps the field open', async () => {
    await openSession(PASS);
    await act(async () => root.render(createElement('div', null, inPanel(VaultPanel), createElement(VaultDialogs))));
    await flush();
    const name = (n: string) => host.querySelector<HTMLElement>(`.vault-row[data-name="${n}"] .vault-name`)!;
    const field = () => host.querySelector<HTMLInputElement>('.vault-row input.inline-edit');
    const type = (v: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field()!, v);
        field()!.dispatchEvent(new Event('input', { bubbles: true }));
      });
    const enter = () =>
      act(async () => void field()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    await act(async () => void name('B').dispatchEvent(new MouseEvent('dblclick', { bubbles: true, ctrlKey: true })));
    expect(field()).toBeNull();
    await act(async () => void name('B').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    expect(field()!.value).toBe('B');
    await type('not a name');
    await enter();
    expect(host.querySelector('.vault-row [role="alert"]')?.textContent).toBe(t('vault.error.invalid_name'));
    expect(calls.filter((c) => c.method === 'PUT')).toEqual([]);
    await type('TAKEN');
    await enter();
    await flush();
    expect(host.querySelector('.vault-row [role="alert"]')?.textContent).toBe(t('vault.error.exists'));
    expect(field()).not.toBeNull();
    await type('B2');
    await enter();
    await flush();
    expect(calls.filter((c) => c.method === 'PUT').at(-1)).toMatchObject({ url: '/api/p/vault/vars/B', body: { to: 'B2' }, token: TOKEN });
    expect(field()).toBeNull();
    // Escape leaves the name as it was.
    await act(async () => void name('D').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    await type('X');
    const puts = calls.filter((c) => c.method === 'PUT').length;
    await act(async () => void field()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(field()).toBeNull();
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(puts);
  });

  it("ends the vault's settings page with Import and Export, which a locked vault takes too", async () => {
    expect(vaultPlugin.settings).toMatchObject({ section: 'vault', extra: VaultSettingsExtra });
    vaultStatus = { mode: 'passphrase', locked: true };
    await act(async () =>
      root.render(createElement('div', null, createElement(VaultSettingsExtra, { viewOnly: false }), createElement(VaultDialogs))),
    );
    await flush();
    const button = (a: string) => host.querySelector<HTMLButtonElement>(`[data-vault-files] [data-action="${a}"]`)!;
    const off = (a: string) => button(a).getAttribute('aria-disabled') === 'true';
    // A setting's row: what it does, its buttons at the end.
    expect(host.querySelector('[data-vault-files].setting .setting-title')?.textContent).toBe(t('vault.settings.transfer'));
    expect(host.querySelector('[data-vault-files] [data-note]')).toBeNull();
    // Locked, the dialogs ask for the passphrase, which unlocks it.
    expect(off('import')).toBe(false);
    await act(async () => button('export').click());
    expect(useVaultDialog.getState().dialog).toEqual({ kind: 'export', names: undefined });
    expect(document.querySelector('.vault-transfer')?.getAttribute('aria-label')).toBe(t('vault.export.title'));
    act(() => useVaultDialog.setState({ dialog: undefined }));
    await act(async () => button('import').click());
    expect(useVaultDialog.getState().dialog).toEqual({ kind: 'import' });
    act(() => useVaultDialog.setState({ dialog: undefined }));
    // View only: both disabled, and said.
    await act(async () => root.render(createElement(VaultSettingsExtra, { viewOnly: true })));
    await flush();
    expect(off('import') && off('export')).toBe(true);
    expect(host.querySelector('[data-vault-files] [data-note]')?.textContent).toBe(t('vault.viewOnly'));
    // A vault without a passphrase yet: nothing to do here.
    vaultStatus = { mode: '', locked: false, setup: true };
    await act(async () => root.render(createElement(VaultSettingsExtra, { viewOnly: false })));
    await act(async () => loadVault());
    expect(off('import')).toBe(true);
    expect(host.querySelector('[data-vault-files] [data-note]')?.textContent).toBe(t('vault.settings.setup'));
  });
});
