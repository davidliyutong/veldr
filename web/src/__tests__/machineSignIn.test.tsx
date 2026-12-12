// @vitest-environment jsdom
// A machine's ssh sign-in as a prompt and its saved sign-in in the
// machine's settings: the prompt shows ssh's own question, offers to
// remember a password or passphrase (off by default, never for a one-time
// code, not while the vault is locked) and sends the answer with that
// choice; the settings row shows what is saved, never the secret, and
// forgets it after a confirmation.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, api: () => Promise.resolve({}), retry: () => {}, stop: () => {} } }));

const api = vi.hoisted(() => ({
  secretStatus: vi.fn(),
  forgetSecret: vi.fn(),
  loginStep: vi.fn(),
  cancelLogin: vi.fn(),
}));
vi.mock('../lib/sshLogin', () => api);

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { SshPrompt } from '../components/SshPrompt';
import { MachineSettingsOverview } from '../components/settings/MachineSettingsOverview';
import { useDialog } from '../dialog';
import { t } from '../i18n';
import { ApiError } from '../lib/api';
import type { MachineState } from '../lib/machine';
import { useSettings } from '../settings';
import { useStore } from '../state/store';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  for (const f of Object.values(api)) f.mockReset();
  useStore.setState({ toasts: [], sshLogin: true } as never);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const PASSWORD = { login: 'L1', prompt: { kind: 'password', text: "u@gpu's password:", remember: true } };
const q = <T extends HTMLElement = HTMLElement>(sel: string) => document.body.querySelector<T>(sel);
const type = (el: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
const click = (el: Element) => act(async () => void (el as HTMLElement).click());
const toasts = () => useStore.getState().toasts.map((x) => x.msg);

describe('ssh sign-in prompt', () => {
  const open = async (onClose = () => {}, onTerminal = () => {}) => {
    await act(async () => root.render(createElement(SshPrompt, { m: 'gpu', label: 'gpu-box', onClose, onTerminal })));
    await flush();
  };

  it('asks ssh’s question and remembers only when ticked', async () => {
    api.secretStatus.mockResolvedValue({ saved: null, vault: 'unlocked' });
    api.loginStep.mockResolvedValueOnce(PASSWORD).mockResolvedValueOnce({ done: true, ok: true, saved: true });
    const onClose = vi.fn();
    await open(onClose);
    expect(api.loginStep).toHaveBeenCalledWith('gpu');
    expect(q('.ssh-prompt')?.getAttribute('aria-label')).toBe(t('auth.title.password', { machine: 'gpu-box' }));
    expect(q('.ssh-prompt-text')?.textContent).toBe("u@gpu's password:");
    const field = q<HTMLInputElement>('.ssh-prompt input[type="password"]')!;
    const box = q<HTMLInputElement>('[data-row="remember"] input')!;
    // Off by default; nothing is sent while the field is empty, and Connect
    // says so; the keyboard is in the field.
    expect([box.checked, box.disabled]).toEqual([false, false]);
    expect(q<HTMLButtonElement>('.ssh-prompt button[type="submit"]')!.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(field);
    await type(field, 'hunter2');
    await click(box);
    await click(q('.ssh-prompt button[type="submit"]')!);
    await flush();
    expect(api.loginStep).toHaveBeenLastCalledWith('gpu', { login: 'L1', value: 'hunter2', remember: true });
    expect(onClose).toHaveBeenCalled();
    expect(toasts()).toEqual([t('auth.saved', { machine: 'gpu-box' })]);
  });

  it('sends remember false when the box is left alone', async () => {
    api.secretStatus.mockResolvedValue({ saved: null, vault: 'unlocked' });
    api.loginStep.mockResolvedValueOnce(PASSWORD).mockResolvedValueOnce({ done: true, ok: true });
    await open();
    await type(q<HTMLInputElement>('.ssh-prompt input[type="password"]')!, 'hunter2');
    await click(q('.ssh-prompt button[type="submit"]')!);
    await flush();
    expect(api.loginStep).toHaveBeenLastCalledWith('gpu', { login: 'L1', value: 'hunter2', remember: false });
    expect(toasts()).toEqual([]);
  });

  it('cannot remember while the vault is locked, and says a saved sign-in waits for it', async () => {
    api.secretStatus.mockResolvedValue({ saved: { kind: 'password', updated: '2026-01-01T00:00:00Z' }, vault: 'locked' });
    api.loginStep.mockResolvedValueOnce(PASSWORD).mockResolvedValueOnce({ done: true, ok: true });
    await open();
    const box = q<HTMLInputElement>('[data-row="remember"] input')!;
    expect([box.checked, box.disabled]).toEqual([false, true]);
    expect(q('[data-hint="remember"]')?.textContent).toBe(t('auth.remember.locked'));
    expect(q('[data-hint="locked"]')?.textContent).toBe(t('auth.savedLocked'));
    await type(q<HTMLInputElement>('.ssh-prompt input[type="password"]')!, 'hunter2');
    await click(q('.ssh-prompt button[type="submit"]')!);
    await flush();
    expect(api.loginStep).toHaveBeenLastCalledWith('gpu', { login: 'L1', value: 'hunter2', remember: false });
  });

  it('shows a key never seen with its fingerprint; only who may trusts it, by that fingerprint', async () => {
    const FP = `SHA256:${'A'.repeat(43)}`;
    const HOSTKEY = {
      login: 'L1',
      prompt: {
        kind: 'hostkey',
        text: "The authenticity of host 'gpu' can't be established.",
        remember: false,
        host: 'gpu (10.0.0.1)',
        fingerprint: FP,
      },
      may_accept: true,
    };
    api.secretStatus.mockResolvedValue({ saved: null, vault: 'unlocked' });
    api.loginStep.mockResolvedValueOnce(HOSTKEY).mockResolvedValueOnce(PASSWORD);
    await open();
    expect(q('.ssh-prompt')?.getAttribute('aria-label')).toBe(t('auth.title.hostkey', { machine: 'gpu-box' }));
    expect(q('[data-row="hostkey"]')?.textContent).toContain('gpu (10.0.0.1)');
    expect(q('[data-fingerprint]')?.textContent).toBe(FP);
    // No field: nothing typed can answer it. The keyboard is on Cancel, the
    // last but one, Trust after it: Enter alone never trusts a key.
    expect(q('.ssh-prompt input')).toBeNull();
    expect(document.activeElement).toBe(q('[data-action="cancel"]'));
    const order = [...document.querySelectorAll<HTMLButtonElement>('.ssh-prompt .dialog-actions button')].map((b) => b.dataset.action);
    expect(order).toEqual(['terminal', 'cancel', 'trust']);
    await click(q('[data-action="trust"]')!);
    await flush();
    expect(api.loginStep).toHaveBeenLastCalledWith('gpu', { login: 'L1', accept_host_key: FP });
    expect(q('.ssh-prompt-text')?.textContent).toBe("u@gpu's password:");

    // A page that may not: it is told so and has no Trust.
    await act(async () => root.unmount());
    root = createRoot(host);
    api.loginStep.mockReset();
    api.loginStep.mockResolvedValueOnce({ ...HOSTKEY, may_accept: false });
    await open();
    expect(q('[data-hint="admin"]')?.textContent).toBe(t('auth.hostKey.adminOnly'));
    expect(q('[data-action="trust"]')).toBeNull();
  });

  it('offers no remembering for a one-time code or without a vault', async () => {
    api.secretStatus.mockResolvedValue({ saved: null, vault: 'unlocked' });
    api.loginStep.mockResolvedValueOnce({ login: 'L1', prompt: { kind: 'other', text: '(u@gpu) Verification code:', remember: false } });
    await open();
    expect(q('.ssh-prompt')?.getAttribute('aria-label')).toBe(t('auth.title.other', { machine: 'gpu-box' }));
    expect(q('[data-row="remember"]')).toBeNull();
    await act(async () => root.unmount());
    root = createRoot(host);
    // Leaving the dialog ends the sign-in under way.
    expect(api.cancelLogin).toHaveBeenCalledWith('gpu', 'L1');

    api.secretStatus.mockResolvedValue({ saved: null, vault: 'off' });
    api.loginStep.mockResolvedValueOnce(PASSWORD);
    await open();
    expect(q('.ssh-prompt input[type="password"]')).not.toBeNull();
    expect(q('[data-row="remember"]')).toBeNull();
  });

  it('says why a sign-in failed, starts again, and hands a host key to the terminal', async () => {
    api.secretStatus.mockResolvedValue({ saved: null, vault: 'unlocked' });
    api.loginStep
      .mockResolvedValueOnce(PASSWORD)
      .mockResolvedValueOnce({ done: true, ok: false, code: 'denied', detail: 'Permission denied (password).' })
      .mockResolvedValueOnce({ done: true, ok: false, code: 'host_key', detail: 'Host key verification failed.' });
    const onClose = vi.fn();
    const onTerminal = vi.fn();
    await open(onClose, onTerminal);
    await type(q<HTMLInputElement>('.ssh-prompt input[type="password"]')!, 'wrong');
    await click(q('.ssh-prompt button[type="submit"]')!);
    await flush();
    expect(q('.ssh-prompt-failed')?.textContent).toBe(t('auth.failed.denied'));
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(q('[data-action="again"]'));
    await click(q('[data-action="again"]')!);
    await flush();
    expect(api.loginStep).toHaveBeenCalledTimes(3);
    expect(q('.ssh-prompt-failed')?.textContent).toContain(t('auth.failed.host_key'));
    await click(q('[data-action="terminal"]')!);
    expect(onTerminal).toHaveBeenCalled();
  });

  it('goes to the terminal on a hub of an earlier release, which has no prompt', async () => {
    api.secretStatus.mockRejectedValue(new ApiError('not_found', 'not found', 404));
    api.loginStep.mockRejectedValueOnce(new ApiError('not_found', 'not found', 404));
    const onTerminal = vi.fn();
    await open(() => {}, onTerminal);
    expect(onTerminal).toHaveBeenCalled();
  });

  it('says when the answer could not be saved', async () => {
    api.secretStatus.mockResolvedValue({ saved: null, vault: 'unlocked' });
    api.loginStep.mockResolvedValueOnce(PASSWORD).mockResolvedValueOnce({ done: true, ok: true, save_error: 'vault_locked' });
    await open();
    await type(q<HTMLInputElement>('.ssh-prompt input[type="password"]')!, 'hunter2');
    await click(q('[data-row="remember"] input')!);
    await click(q('.ssh-prompt button[type="submit"]')!);
    await flush();
    expect(toasts().length).toBe(1);
    expect(toasts()[0]).toContain('gpu-box');
    expect(toasts()[0]).not.toContain('hunter2');
  });
});

describe('saved sign-in in a machine’s settings', () => {
  const machine = (over: Partial<MachineState> = {}): MachineState => ({
    id: 'gpu',
    label: 'gpu-box',
    kind: 'ssh',
    target: 'u@gpu',
    status: 'ready',
    enabled: true,
    updated_at: 0,
    ...over,
  });
  const render = async (m: MachineState, viewOnly = false) => {
    await act(async () => {
      useSettings.setState({ loaded: true, defs: [], sections: [], values: {}, machineValues: {}, problems: [], file: '' } as never);
      root.render(createElement(MachineSettingsOverview, { m, viewOnly, onReplaced: () => {} }));
    });
    await flush();
  };
  const row = () => host.querySelector<HTMLElement>('.setting[data-row="ssh-secret"]');

  it('shows what is saved and forgets it after a confirmation', async () => {
    api.secretStatus.mockResolvedValue({ saved: { kind: 'password', updated: new Date().toISOString() }, vault: 'unlocked' });
    api.forgetSecret.mockResolvedValue({ removed: true });
    await render(machine());
    expect(api.secretStatus).toHaveBeenCalledWith('gpu');
    expect(row()?.getAttribute('data-saved')).toBe('password');
    expect(row()?.querySelector('.ui-badge')?.textContent).toBe(t('settings.machine.secret.password'));
    await click(row()!.querySelector('button')!);
    // Asked first; cancelled, nothing is forgotten.
    const asked = useDialog.getState().current!;
    expect(asked.kind).toBe('confirm');
    await act(async () => (asked as { resolve(ok: boolean): void }).resolve(false));
    expect(api.forgetSecret).not.toHaveBeenCalled();
    await click(row()!.querySelector('button')!);
    await act(async () => (useDialog.getState().current as { resolve(ok: boolean): void }).resolve(true));
    await flush();
    expect(api.forgetSecret).toHaveBeenCalledWith('gpu');
    expect(row()?.getAttribute('data-saved')).toBe('');
    expect(row()?.textContent).toContain(t('settings.machine.secret.none'));
    expect(toasts()).toEqual([t('settings.machine.secret.forgotten', { machine: 'gpu-box' })]);
  });

  it('lists a passphrase and a password kept together, each forgotten on its own', async () => {
    const now = new Date().toISOString();
    api.secretStatus.mockResolvedValue({
      saved: { kind: 'password', updated: now },
      secrets: [
        { kind: 'password', updated: now },
        { kind: 'passphrase', updated: now },
      ],
      vault: 'unlocked',
    });
    api.forgetSecret.mockResolvedValue({ removed: true });
    await render(machine());
    expect(row()?.getAttribute('data-saved')).toBe('password passphrase');
    await click(row()!.querySelector<HTMLButtonElement>('[data-secret="password"] button')!);
    await act(async () => (useDialog.getState().current as { resolve(ok: boolean): void }).resolve(true));
    await flush();
    expect(api.forgetSecret).toHaveBeenCalledWith('gpu', 'password');
    expect(row()?.getAttribute('data-saved')).toBe('passphrase');
  });

  it('says a saved sign-in waits for the locked vault', async () => {
    api.secretStatus.mockResolvedValue({ saved: { kind: 'passphrase', updated: '2026-01-01T00:00:00Z' }, vault: 'locked' });
    await render(machine({ status: 'auth_required' }));
    expect(row()?.querySelector('.ui-badge')?.textContent).toBe(t('settings.machine.secret.passphrase'));
    expect(row()?.textContent).toContain(t('settings.machine.secret.locked'));
  });

  it('is not there for the local machine or a viewer', async () => {
    api.secretStatus.mockResolvedValue({ saved: null, vault: 'unlocked' });
    await render(machine({ kind: 'local', target: undefined }));
    expect(row()).toBeNull();
    await render(machine(), true);
    expect(row()).toBeNull();
    expect(api.secretStatus).not.toHaveBeenCalled();
  });
});
