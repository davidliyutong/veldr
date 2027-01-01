// @vitest-environment jsdom
//
// The vault's export and import dialogs and the variable list's choice
// (plugins/vault) against a stand-in for the hub: the hub builds the
// export file and reads an import, so the page sends passphrases and the
// file's text and never gets a value; export/import ask for the vault's
// passphrase only when locked; an import previews, takes a choice per variable
// and imports in one call; chosen variables are exported or deleted together.

import { dispatchInput, fillInput } from '@workspace/ui/testing/input';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';

import { useStore } from '../../../../renderer/src/state/store';
import { useDialog } from '@workspace/ui/dialogState';
import { t } from '@host/i18n';
import { APP_SLUG } from '@workspace/client-core/brand';
import { withPlugins } from '@test/plugins';
import { inPanel } from '@test/panel';
import { VaultPanel } from '../VaultPanel';
import { VaultDialogs } from '../Transfer';
import { loadVault, unlockVault, useVault, vaultApi, VaultError } from '../api';
import { vaultWork } from '../work';
import { openVaultExport, openVaultImport, vaultPlugin } from '..';
import { VaultSettingsExtra } from '../SettingsExtra';
import { useVaultDialog } from '../dialogs';

interface Call {
  method: string;
  url: string;
  body?: Record<string, unknown>;
}

const PASS = 'right passphrase';
const FILE_PASS = 'a long file phrase';
const FILE = '{"format":"x-vault-export","version":1,"ciphertext":"c2VhbGVk"}';

const flush = () => act(async () => new Promise((r) => setTimeout(r, 0)));

const type = (el: HTMLInputElement, v: string) => {
  dispatchInput(el, v);
};

const field = (label: string) =>
  [...document.querySelectorAll<HTMLLabelElement>('.vault-transfer label.vault-field')]
    .find((l) => l.querySelector('span')?.textContent === label)!
    .querySelector('input')!;

const submit = () => document.querySelector<HTMLButtonElement>('.vault-transfer button[type="submit"]')!;

describe('vault files and choices', () => {
  withPlugins([vaultPlugin]);
  const ui = withTestRoot();
  let calls: Call[];
  let saved: { name: string; text: string }[];
  let vaultStatus: { mode: string; locked: boolean; setup?: boolean };

  beforeEach(() => {
    calls = [];
    saved = [];
    vaultStatus = { mode: 'passphrase', locked: true };
    useVault.setState({ status: undefined, variables: [], log: [], error: undefined });
    useVaultDialog.setState({ dialog: undefined });
    useStore.setState({
      order: ['local', 'gpu'],
      machines: { local: { label: 'This Mac', kind: 'local' }, gpu: { label: 'GPU box' } } as never,
    });
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });
      const json = (v: unknown, code = 200) => new Response(JSON.stringify(v), { status: code });
      if (url === '/api/p/vault' && method === 'GET')
        return json({
          status: vaultStatus,
          variables: ['A', 'B', 'C', 'D'].map((name) => ({
            name,
            description: '',
            created: '',
            updated: '',
          })),
        });
      if (url === '/api/p/vault/log') return json({ log: [] });
      if (url === '/api/p/vault/unlock' && method === 'POST') {
        if (body.passphrase !== PASS) return json({ error: 'wrong_passphrase' }, 403);
        vaultStatus = { mode: 'passphrase', locked: false };
        return json({ status: vaultStatus });
      }
      if (vaultStatus.locked) return json({ error: 'vault_locked' }, 409);
      if (url === '/api/p/vault/export') {
        return new Response(FILE, { status: 200 });
      }
      if (url === '/api/p/vault/import/preview') {
        if (body.passphrase !== FILE_PASS) return json({ error: 'file_passphrase' }, 400);
        return json({
          exported: '2026-01-02T03:04:05Z',
          variables: [
            { name: 'NEW', description: 'new one', exists: false },
            { name: 'A', description: '', exists: true },
            { name: 'B', description: '', exists: true },
            { name: 'bad-name', description: '', exists: false, invalid: 'invalid_name' },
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
  });
  afterEach(() => {
    ui.unmount();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('unlocks when locked and exports the chosen variables', async () => {
    await ui.renderAsync(createElement(VaultDialogs));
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
    // Locked: unlocks first, then exports without sending the vault passphrase.
    const urls = calls.map((c) => c.url);
    expect(urls.indexOf('/api/p/vault/unlock')).toBeLessThan(urls.indexOf('/api/p/vault/export'));
    const exp = calls.find((c) => c.url === '/api/p/vault/export')!;
    expect(exp).toMatchObject({ method: 'POST', body: { filePassphrase: FILE_PASS, names: ['A', 'C'] } });
    expect(saved).toHaveLength(1);
    expect(saved[0].name).toMatch(new RegExp(`^${APP_SLUG}-vault-\\d{4}-\\d\\d-\\d\\d\\.json$`));
    expect(document.querySelector('.vault-transfer')).toBeNull();
  });

  it('exports all when unlocked without asking for the vault passphrase, and reports unlock errors when locked', async () => {
    await ui.renderAsync(createElement(VaultDialogs));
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
    expect(saved).toHaveLength(0);

    // Once unlocked, no vault passphrase field is shown.
    await act(async () => unlockVault(PASS));
    await act(async () => openVaultExport());
    await flush();
    expect(document.querySelectorAll('.vault-transfer input[type="password"]')).toHaveLength(2);
    await act(async () => {
      type(field(t('vault.export.filePassphrase')), FILE_PASS);
      type(field(t('vault.passphraseRepeat')), FILE_PASS);
    });
    await act(async () => submit().click());
    await flush();
    expect(calls.find((c) => c.url === '/api/p/vault/export')?.body).toEqual({ all: true, filePassphrase: FILE_PASS });
    expect(saved).toHaveLength(1);
  });

  it('previews a file without values, takes a choice per variable and imports in one call', async () => {
    await unlockVault(PASS);
    await ui.renderAsync(createElement(VaultDialogs));
    await act(async () => openVaultImport());
    await flush();
    // Unlocked: no vault passphrase is asked.
    expect(document.querySelectorAll('.vault-transfer input[type="password"]')).toHaveLength(1);
    // The file is chosen with the kit's file field: its button, then its name.
    expect(document.querySelector('[data-field="file"] [data-file-choose]')).not.toBeNull();
    const input = document.querySelector<HTMLInputElement>('[data-field="file"] input[type="file"]')!;
    const pick = async (file: File) => {
      Object.defineProperty(input, 'files', { configurable: true, value: [file] });
      await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })));
    };
    // A previous file can finish reading, or its preview arrive, after a
    // replacement with the same name and passphrase.
    const slow = new File(['old'], 'vault.json');
    let finish!: (text: string) => void;
    vi.spyOn(slow, 'text').mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    await pick(slow);
    await act(async () => type(field(t('vault.import.filePassphrase')), FILE_PASS));
    await act(async () => submit().click());
    await pick(new File(['other'], 'vault.json'));
    await act(async () => finish('old'));
    expect(calls.some((c) => c.url.endsWith('/preview'))).toBe(false);

    let reply!: () => void;
    vi.spyOn(vaultApi, 'importPreview').mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => (reply = resolve));
      return { variables: [] };
    });
    await act(async () => submit().click());
    await flush();
    await pick(new File([FILE], 'vault.json', { type: 'application/json' }));
    await act(async () => reply());
    expect(document.querySelector('[data-field="file"]')).not.toBeNull();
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
  const rowOf = (name: string) => ui.host.querySelector<HTMLElement>(`[role="row"][data-sel-id="${name}"]`)!;
  const chosen = () => [...ui.host.querySelectorAll<HTMLElement>('[role="row"][aria-selected="true"]')].map((r) => r.dataset.selId);
  const count = () => ui.host.querySelector('.ui-selection-count')?.textContent ?? '';
  const click = (el: Element, o: MouseEventInit = {}) =>
    act(async () => void el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...o })));

  it('chooses variables (all, a range with shift) and exports or deletes them together', async () => {
    await unlockVault(PASS);
    await ui.renderAsync(createElement('div', null, inPanel(VaultPanel), createElement(VaultDialogs)));
    await flush();
    // No lone Select All: the header's Select starts choosing, its bar has Select All.
    expect(ui.host.querySelector('[data-select-all]')).toBeNull();
    await act(async () => ui.host.querySelector<HTMLButtonElement>('[data-select-toggle]')!.click());
    const all = () => ui.host.querySelector<HTMLInputElement>('[data-select-all]')!;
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
    await act(async () => ui.host.querySelector<HTMLButtonElement>('[data-bulk="export"]')!.click());
    expect(useVaultDialog.getState().dialog).toEqual({ kind: 'export', names: ['B', 'D'] });
    act(() => useVaultDialog.setState({ dialog: undefined }));

    // Delete them after one confirmation that says how many and names them: one request.
    await click(rowOf('C'));
    const del = ui.host.querySelector<HTMLButtonElement>('[data-bulk="delete"]')!;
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
    expect(ui.host.querySelector('.callout.error')).toBeNull();
    expect(count()).toBe(t('ui.selection.count', { n: 0 }));
    // A request that fails is said.
    await click(rowOf('A'));
    await act(async () => ui.host.querySelector<HTMLButtonElement>('[data-bulk="delete"]')!.click());
    const again = useDialog.getState().current;
    await act(async () => {
      if (again?.kind === 'confirm') again.resolve(true);
    });
    await flush();
    expect(ui.host.querySelector('.callout.error')?.textContent).toContain(t('vault.error.failed'));
    // Done ends choosing; the header's tabs come back.
    await act(async () => ui.host.querySelector<HTMLButtonElement>('[data-selection-done]')!.click());
    expect(ui.host.querySelector('[data-select-all]')).toBeNull();
  });

  it('chooses rows with Ctrl- and Shift-clicks, keeps only rows shown, and clears with Escape', async () => {
    await unlockVault(PASS);
    await ui.renderAsync(createElement('div', null, inPanel(VaultPanel), createElement(VaultDialogs)));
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
    const rows = ui.host.querySelector<HTMLElement>('.vault-list [role="grid"]')!;
    expect(document.activeElement).toBe(rows);
    const key = (k: string, o: KeyboardEventInit = {}) =>
      act(
        async () =>
          void document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...o })),
      );
    await key('a', { ctrlKey: true });
    expect(chosen()).toEqual(['A', 'B', 'C', 'D']);
    // A row the filter hides leaves the choice.
    const search = ui.host.querySelector<HTMLInputElement>('.ui-panel-header-filter')!;
    await fillInput(search, 'b');
    expect(count()).toBe(t('ui.selection.count', { n: 1 }));
    await fillInput(search, '');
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
    await unlockVault(PASS);
    await ui.renderAsync(createElement('div', null, inPanel(VaultPanel), createElement(VaultDialogs)));
    await flush();
    const name = (n: string) => ui.host.querySelector<HTMLElement>(`.vault-row[data-name="${n}"] .vault-name`)!;
    const field = () => ui.host.querySelector<HTMLInputElement>('.vault-row input.inline-edit');
    const type = (v: string) => fillInput(field()!, v);
    const enter = () =>
      act(async () => void field()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    await act(async () => void name('B').dispatchEvent(new MouseEvent('dblclick', { bubbles: true, ctrlKey: true })));
    expect(field()).toBeNull();
    await act(async () => void name('B').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    expect(field()!.value).toBe('B');
    await type('not a name');
    await enter();
    expect(ui.host.querySelector('.vault-row [role="alert"]')?.textContent).toBe(t('vault.error.invalid_name'));
    expect(calls.filter((c) => c.method === 'PUT')).toEqual([]);
    await type('TAKEN');
    await enter();
    await flush();
    expect(ui.host.querySelector('.vault-row [role="alert"]')?.textContent).toBe(t('vault.error.exists'));
    expect(field()).not.toBeNull();
    await type('B2');
    await enter();
    await flush();
    expect(calls.filter((c) => c.method === 'PUT').at(-1)).toMatchObject({ url: '/api/p/vault/vars/B', body: { to: 'B2' } });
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
    await ui.renderAsync(createElement('div', null, createElement(VaultSettingsExtra), createElement(VaultDialogs)));
    await flush();
    const button = (a: string) => ui.host.querySelector<HTMLButtonElement>(`[data-vault-files] [data-action="${a}"]`)!;
    const off = (a: string) => button(a).getAttribute('aria-disabled') === 'true';
    // A setting's row: what it does, its buttons at the end.
    expect(ui.host.querySelector('[data-vault-files].setting .setting-title')?.textContent).toBe(t('vault.settings.transfer'));
    expect(ui.host.querySelector('[data-vault-files] [data-note]')).toBeNull();
    // Locked, the dialogs ask for the passphrase, which unlocks it.
    expect(off('import')).toBe(false);
    await act(async () => button('export').click());
    expect(useVaultDialog.getState().dialog).toEqual({ kind: 'export', names: undefined });
    expect(document.querySelector('.vault-transfer')?.getAttribute('aria-label')).toBe(t('vault.export.title'));
    act(() => useVaultDialog.setState({ dialog: undefined }));
    await act(async () => button('import').click());
    expect(useVaultDialog.getState().dialog).toEqual({ kind: 'import' });
    act(() => useVaultDialog.setState({ dialog: undefined }));
    // A vault without a passphrase yet: nothing to do here.
    vaultStatus = { mode: '', locked: false, setup: true };
    await ui.renderAsync(createElement(VaultSettingsExtra));
    await act(async () => loadVault());
    expect(off('import')).toBe(true);
    expect(ui.host.querySelector('[data-vault-files] [data-note]')?.textContent).toBe(t('vault.settings.setup'));
  });

  it('cancelling ExportDialog mid-encryption prevents late download and never closes a newly opened dialog', async () => {
    await unlockVault(PASS);
    await ui.renderAsync(createElement(VaultDialogs));
    await act(async () => openVaultExport(['A']));
    await flush();
    let resolveExport!: (text: string) => void;
    const exportSpy = vi.spyOn(vaultApi, 'exportFile').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveExport = resolve;
        }),
    );
    await act(async () => {
      type(field(t('vault.export.filePassphrase')), FILE_PASS);
      type(field(t('vault.passphraseRepeat')), FILE_PASS);
    });
    await act(async () => submit().click());
    await flush();
    expect(vaultWork.isRunning('transfer:export')).toBe(true);

    // User cancels during KDF/encryption and opens a new ImportDialog.
    const cancelBtn = [...document.querySelectorAll<HTMLButtonElement>('.vault-transfer .dialog-actions button')].find(
      (b) => b.textContent === t('dialog.cancel'),
    )!;
    await act(async () => cancelBtn.click());
    expect(useVaultDialog.getState().dialog).toBeUndefined();
    await act(async () => openVaultImport());
    const replacement = useVaultDialog.getState().dialog;
    expect(replacement?.kind).toBe('import');

    // Stale export finishes -> must NOT download and must NOT close the new dialog.
    await act(async () => resolveExport(FILE));
    await flush();
    expect(saved).toHaveLength(0);
    expect(useVaultDialog.getState().dialog).toBe(replacement);
    expect(vaultWork.getState()).toEqual({});
    exportSpy.mockRestore();
  });

  it('surfaces ImportDialog.commit failures via global toast when the dialog closes mid-flight', async () => {
    useStore.setState({ toasts: [] });
    await unlockVault(PASS);
    await ui.renderAsync(createElement(VaultDialogs));
    await act(async () => openVaultImport());
    await flush();
    const input = document.querySelector<HTMLInputElement>('[data-field="file"] input[type="file"]')!;
    const file = new File([FILE], 'vault.json', { type: 'application/json' });
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })));
    await act(async () => type(field(t('vault.import.filePassphrase')), FILE_PASS));
    await act(async () => submit().click());
    await flush();

    let rejectImport!: (err: unknown) => void;
    const importSpy = vi.spyOn(vaultApi, 'importFile').mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectImport = reject;
        }),
    );
    await act(async () => submit().click());
    await flush();
    expect(vaultWork.isRunning('transfer:import')).toBe(true);

    // Close dialog before import finishes.
    await act(async () => useVaultDialog.setState({ dialog: undefined }));
    await act(async () => rejectImport(new VaultError('failed')));
    await flush();
    expect(useStore.getState().toasts).toContainEqual(expect.objectContaining({ msg: t('vault.error.failed'), kind: 'error' }));
    expect(vaultWork.getState()).toEqual({});
    importSpy.mockRestore();
  });
});
