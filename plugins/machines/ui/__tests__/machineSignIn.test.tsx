// @vitest-environment jsdom
// A machine's ssh sign-in as a prompt and its saved sign-in in the
// machine's settings: the prompt shows ssh's own question, offers to
// remember a password or passphrase (off by default, never for a one-time
// code, not while the vault is locked) and sends the answer with that
// choice; the settings row shows what is saved, never the secret, and
// forgets it after a confirmation.
import { fillInput } from '@workspace/ui/testing/input';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../renderer/src/lib/conn', () => ({
  conn: { setTheme: () => {}, api: () => Promise.resolve({}), retry: () => {}, stop: () => {} },
}));

const api = vi.hoisted(() => ({
  secretStatus: vi.fn<typeof import('../sshLogin').secretStatus>(),
  forgetSecret: vi.fn<typeof import('../sshLogin').forgetSecret>(),
  loginStep: vi.fn(),
  cancelLogin: vi.fn(),
}));
vi.mock('../sshLogin', () => api);

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { currentDialog, openLogin } from '../dialogState';
import { AuthDialog } from '../AuthDialog';
import { SshPrompt } from '../SshPrompt';
import { MachineSettingsOverview } from '../MachineSettingsOverview';
import { useDialog } from '@workspace/ui/dialogState';
import { t } from '@host/i18n';
import { ApiError } from '@host/http';
import type { MachineState, MachineStateBase } from '@host/machine';
import { useSettings } from '@host/settings';
import { useStore } from '../../../../renderer/src/state/store';

let host: HTMLElement;
let root: Root;
const initial = useStore.getState();
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  for (const f of Object.values(api)) f.mockReset();
  api.secretStatus.mockResolvedValue({ secrets: [], vault: 'unlocked' });
  useStore.setState({ toasts: [], sshLogin: true });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  const { connected, machines, toasts, sshLogin } = initial;
  useStore.setState({ connected, machines, toasts, sshLogin });
});

const PASSWORD = { login: 'L1', prompt: { kind: 'password', text: "u@gpu's password:", remember: true } };
const q = <T extends HTMLElement = HTMLElement>(sel: string) => document.body.querySelector<T>(sel);
const click = (el: Element) => act(async () => void (el as HTMLElement).click());
const toasts = () => useStore.getState().toasts.map((x) => x.msg);

describe('ssh sign-in prompt', () => {
  const open = async (onClose = () => {}, onTerminal = () => {}) => {
    await act(async () => root.render(createElement(SshPrompt, { m: 'gpu', label: 'gpu-box', onClose, onTerminal })));
    await flush();
  };

  it('discards the previous answer and remember choice when switching sign-in targets', async () => {
    const original = useStore.getState();
    const machine = (id: string): MachineState => ({ id, label: id, kind: 'ssh', status: 'auth_required', enabled: true, updated_at: 0 });
    api.loginStep.mockResolvedValueOnce(PASSWORD).mockResolvedValueOnce({ ...PASSWORD, login: 'L2' });
    try {
      useStore.setState({ machines: { first: machine('first'), second: machine('second') } });
      openLogin('first');
      await act(async () => root.render(createElement(AuthDialog)));
      const password = () => q<HTMLInputElement>('.ssh-prompt input[type="password"]')!;
      const remember = () => q<HTMLInputElement>('[data-row="remember"] input')!;
      await fillInput(password(), 'draft');
      await click(remember());
      await act(async () => openLogin('second'));
      expect(api.cancelLogin).toHaveBeenCalledWith('first', 'L1');
      expect(password().value).toBe('');
      expect(remember().checked).toBe(false);
      await act(async () => useStore.setState({ connected: !original.connected }));
      expect(api.cancelLogin).toHaveBeenCalledWith('second', 'L2');
      expect(q('.ssh-prompt')).toBeNull();
      expect(currentDialog().kind).toBe('closed');
    } finally {
      await act(async () => useStore.setState({ machines: original.machines, connected: original.connected }));
    }
  });

  it('asks ssh’s question and remembers only when ticked', async () => {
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
    await fillInput(field, 'hunter2');
    await click(box);
    await click(q('.ssh-prompt button[type="submit"]')!);
    await flush();
    expect(api.loginStep).toHaveBeenLastCalledWith('gpu', { login: 'L1', value: 'hunter2', remember: true });
    expect(onClose).toHaveBeenCalled();
    expect(toasts()).toEqual([t('auth.saved', { machine: 'gpu-box' })]);
  });

  it('requires a separate remember choice for the next SSH question', async () => {
    api.loginStep
      .mockResolvedValueOnce(PASSWORD)
      .mockResolvedValueOnce({ ...PASSWORD, prompt: { ...PASSWORD.prompt, kind: 'passphrase', text: 'Unlock key' } })
      .mockResolvedValueOnce({ done: true, ok: true });
    await open();
    await fillInput(q<HTMLInputElement>('.ssh-prompt input[type="password"]')!, 'first answer');
    await click(q('[data-row="remember"] input')!);
    await click(q('.ssh-prompt button[type="submit"]')!);
    expect(q<HTMLInputElement>('.ssh-prompt input[type="password"]')?.value).toBe('');
    expect(q<HTMLInputElement>('[data-row="remember"] input')?.checked).toBe(false);
    await fillInput(q<HTMLInputElement>('.ssh-prompt input[type="password"]')!, 'hunter2');
    await click(q('.ssh-prompt button[type="submit"]')!);
    await flush();
    expect(api.loginStep).toHaveBeenLastCalledWith('gpu', { login: 'L1', value: 'hunter2', remember: false });
    expect(toasts()).toEqual([]);
  });

  it('cannot remember while the vault is locked, and says a saved sign-in waits for it', async () => {
    api.secretStatus.mockResolvedValue({ secrets: [{ kind: 'password', updated: '2026-01-01T00:00:00Z' }], vault: 'locked' });
    api.loginStep.mockResolvedValueOnce(PASSWORD).mockResolvedValueOnce({ done: true, ok: true });
    await open();
    const box = q<HTMLInputElement>('[data-row="remember"] input')!;
    expect([box.checked, box.disabled]).toEqual([false, true]);
    expect(q('[data-hint="remember"]')?.textContent).toBe(t('auth.remember.locked'));
    expect(q('[data-hint="locked"]')?.textContent).toBe(t('auth.savedLocked'));
    await fillInput(q<HTMLInputElement>('.ssh-prompt input[type="password"]')!, 'hunter2');
    await click(q('.ssh-prompt button[type="submit"]')!);
    await flush();
    expect(api.loginStep).toHaveBeenLastCalledWith('gpu', { login: 'L1', value: 'hunter2', remember: false });
  });

  it('shows a key never seen with its fingerprint; trust requires the displayed fingerprint', async () => {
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
    };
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
    await act(async () => void q('.ssh-prompt')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(api.loginStep).toHaveBeenCalledTimes(1);
    await click(q('[data-action="trust"]')!);
    await flush();
    expect(api.loginStep).toHaveBeenLastCalledWith('gpu', { login: 'L1', accept_host_key: FP });
    expect(q('.ssh-prompt-text')?.textContent).toBe("u@gpu's password:");

    // A key without a fingerprint cannot be trusted.
    await act(async () => root.unmount());
    root = createRoot(host);
    api.loginStep.mockReset();
    api.loginStep.mockResolvedValueOnce({ ...HOSTKEY, prompt: { ...HOSTKEY.prompt, fingerprint: '' } });
    await open();
    expect(q('[data-action="trust"]')).toBeNull();
  });

  it('offers no remembering for a one-time code or without a vault', async () => {
    api.loginStep.mockResolvedValueOnce({ login: 'L1', prompt: { kind: 'other', text: '(u@gpu) Verification code:', remember: false } });
    await open();
    expect(q('.ssh-prompt')?.getAttribute('aria-label')).toBe(t('auth.title.other', { machine: 'gpu-box' }));
    expect(q('[data-row="remember"]')).toBeNull();
    await act(async () => root.unmount());
    root = createRoot(host);
    // Leaving the dialog ends the sign-in under way.
    expect(api.cancelLogin).toHaveBeenCalledWith('gpu', 'L1');

    api.secretStatus.mockResolvedValue({ secrets: [], vault: 'off' });
    api.loginStep.mockResolvedValueOnce(PASSWORD);
    await open();
    expect(q('.ssh-prompt input[type="password"]')).not.toBeNull();
    expect(q('[data-row="remember"]')).toBeNull();
  });

  it('says why a sign-in failed, starts again, and hands a host key to the terminal', async () => {
    api.loginStep
      .mockResolvedValueOnce(PASSWORD)
      .mockResolvedValueOnce({ done: true, ok: false, code: 'denied', detail: 'Permission denied (password).' })
      .mockResolvedValueOnce({ done: true, ok: false, code: 'host_key', detail: 'Host key verification failed.' });
    const onClose = vi.fn();
    const onTerminal = vi.fn();
    await open(onClose, onTerminal);
    await fillInput(q<HTMLInputElement>('.ssh-prompt input[type="password"]')!, 'wrong');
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
    api.loginStep.mockResolvedValueOnce(PASSWORD).mockResolvedValueOnce({ done: true, ok: true, save_error: 'vault_locked' });
    await open();
    await fillInput(q<HTMLInputElement>('.ssh-prompt input[type="password"]')!, 'hunter2');
    await click(q('[data-row="remember"] input')!);
    await click(q('.ssh-prompt button[type="submit"]')!);
    await flush();
    expect(toasts().length).toBe(1);
    expect(toasts()[0]).toContain('gpu-box');
    expect(toasts()[0]).not.toContain('hunter2');
  });
});

describe('saved sign-in in a machine’s settings', () => {
  const machine = (over: Partial<MachineStateBase> & { status?: Exclude<MachineState['status'], 'error'> } = {}): MachineState => ({
    id: 'gpu',
    label: 'gpu-box',
    kind: 'ssh',
    target: 'u@gpu',
    status: 'ready',
    enabled: true,
    updated_at: 0,
    ...over,
  });
  const render = async (m: MachineState) => {
    await act(async () => {
      // The hub can forget credentials for a configured machine even before SSH connects.
      useStore.setState({ connected: true, machines: { [m.id]: m } });
      useSettings.setState({ loaded: true, defs: [], sections: [], values: {}, machineValues: {}, problems: [], file: '' } as never);
      root.render(createElement(MachineSettingsOverview, { m, onReplaced: () => {} }));
    });
    await flush();
  };
  const row = () => host.querySelector<HTMLElement>('.setting[data-row="ssh-secret"]');

  it('confirms each deletion and keeps the other kind until explicitly forgotten', async () => {
    const updated = '2026-01-01T00:00:00Z';
    api.secretStatus.mockResolvedValue({
      secrets: [
        { kind: 'password', updated },
        { kind: 'passphrase', updated },
      ],
      vault: 'unlocked',
    });
    api.forgetSecret.mockResolvedValue({ removed: true });
    await render(machine({ status: 'auth_required' }));
    expect(api.secretStatus).toHaveBeenCalledWith('gpu', expect.any(AbortSignal));
    expect(row()?.getAttribute('data-saved')).toBe('password passphrase');
    expect(row()?.querySelector('.ui-badge')?.textContent).toBe(t('settings.machines.machine.secret.password'));
    const forget = async (kind: string, confirm: boolean) => {
      await click(row()!.querySelector(`[data-secret="${kind}"] button`)!);
      const asked = useDialog.getState().current!;
      expect(asked.kind).toBe('confirm');
      await act(async () => (asked as { resolve(ok: boolean): void }).resolve(confirm));
      await flush();
    };
    await forget('password', false);
    expect(api.forgetSecret).not.toHaveBeenCalled();
    await forget('password', true);
    expect(api.forgetSecret).toHaveBeenCalledWith('gpu', 'password');
    expect(row()?.getAttribute('data-saved')).toBe('passphrase');
    expect(toasts()).toEqual([t('settings.machines.machine.secret.forgotten', { machine: 'gpu-box' })]);
    await forget('passphrase', true);
    expect(api.forgetSecret).toHaveBeenLastCalledWith('gpu', 'passphrase');
    expect(row()?.getAttribute('data-saved')).toBe('');
    expect(row()?.textContent).toContain(t('settings.machines.machine.secret.none'));
  });

  it('says a saved sign-in waits for the locked vault', async () => {
    api.secretStatus.mockResolvedValue({ secrets: [{ kind: 'passphrase', updated: '2026-01-01T00:00:00Z' }], vault: 'locked' });
    await render(machine({ status: 'auth_required' }));
    expect(row()?.querySelector('.ui-badge')?.textContent).toBe(t('settings.machines.machine.secret.passphrase'));
    expect(row()?.textContent).toContain(t('settings.machines.machine.secret.locked'));
  });

  it('is not there for the local machine', async () => {
    await render(machine({ kind: 'local', target: undefined }));
    expect(row()).toBeNull();
    expect(api.secretStatus).not.toHaveBeenCalled();
  });
});
