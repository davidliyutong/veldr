// @vitest-environment jsdom
//
// Interactive Git SSH authentication prompt dialog (`GitAuthDialog.tsx`),
// `runRemoteWithAuth` (`auth.ts`), `runGit` error/cancel/Open Terminal toast
// behavior, and masking for passphrase, password AND other prompt kinds.
import { fillInput } from '@workspace/ui/testing/input';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../../../../renderer/src/lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true } }));

import { t } from '@host/i18n';
import { terms } from '@host/terminals';
import { actions } from '@host/workspace';
import { resetOverlays } from '@workspace/ui/overlay';
import { readyMachine, settle } from '@test/hub';
import { withPlugins } from '@test/plugins';
import { notifyAccessChanged } from '../../../../renderer/src/platform/access';
import { useStore } from '../../../../renderer/src/state/store';
import { gitPlugin } from '..';
import { GitAuthDialog } from '../GitAuthDialog';
import { bindGitAuth, isRemoteGitAction, resetGitAuth, runRemoteWithAuth, useGitAuth } from '../auth';
import { runGit } from '../state';
import type { RemoteStep } from '../../shared/contract.ts';

withPlugins([gitPlugin]);

const FP = 'SHA256:' + 'Z'.repeat(43);
const ROOT = '/home/u/project';

async function flush() {
  for (let i = 0; i < 4; i++) await act(async () => settle());
}

describe('GitAuthDialog and interactive remote Git operations', () => {
  let host: HTMLDivElement;
  let root: Root;
  let steps: RemoteStep[];
  let emit: (step: RemoteStep) => void;
  const calls: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];

  const q = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel);
  const click = (el: HTMLElement) => act(async () => el.click());

  beforeEach(async () => {
    resetGitAuth();
    resetOverlays();
    calls.length = 0;
    steps = [];
    useStore.setState({ connected: true, toasts: [], machines: { m: readyMachine('m') } });
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://x');
      const method = init?.method ?? 'GET';
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      calls.push({ method, path: url.pathname, body });
      if (method === 'DELETE' && url.pathname.includes('/p/git/remote/')) {
        return Response.json({ cancelled: true });
      }
      if (method === 'POST' && url.pathname.endsWith('/p/git/remote')) {
        if (body?.op) {
          emit(steps.shift()!);
          return Response.json({ accepted: true });
        }
        return new Response(
          new ReadableStream({
            start(out) {
              emit = (step) => {
                out.enqueue(new TextEncoder().encode(JSON.stringify(step) + '\n'));
                if ('done' in step) out.close();
              };
              init?.signal?.addEventListener('abort', () => out.error(init?.signal?.reason), { once: true });
              emit(steps.shift()!);
            },
          }),
        );
      }
      if (url.pathname.endsWith('/watch')) return Response.json({ token: 't', refs: 'r', config: 'c' });
      if (url.pathname.endsWith('/status')) return Response.json({ branch: 'main', head: 'h1', ahead: 0, behind: 0, files: [] });
      if (url.pathname.endsWith('/repo'))
        return Response.json({ root: ROOT, gitDir: `${ROOT}/.git`, commonDir: `${ROOT}/.git`, ahead: 0, behind: 0, remotes: ['origin'] });
      return Response.json({});
    });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root.render(createElement(GitAuthDialog)));
  });

  afterEach(async () => {
    resetGitAuth();
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('classifies remote actions strictly (branchDelete/tagDelete require remote)', () => {
    expect(isRemoteGitAction('fetch', {})).toBe(true);
    expect(isRemoteGitAction('pull', {})).toBe(true);
    expect(isRemoteGitAction('push', {})).toBe(true);
    expect(isRemoteGitAction('branchDelete', { name: 'x', remote: 'origin' })).toBe(true);
    expect(isRemoteGitAction('branchDelete', { name: 'x' })).toBe(false);
    expect(isRemoteGitAction('tagDelete', { name: 'v1', remote: 'origin' })).toBe(true);
    expect(isRemoteGitAction('tagDelete', { name: 'v1' })).toBe(false);
    expect(isRemoteGitAction('commit', {})).toBe(false);
  });

  it('renders nothing when no prompt occurs and handles passphrase -> wrong -> retry cleanly', async () => {
    expect(q('.git-auth')).toBeNull();
    steps = [{ done: true, ok: true, output: 'up to date' }];
    expect(await runRemoteWithAuth('m', ROOT, 'fetch', { all: true })).toEqual({ output: 'up to date' });
    expect(q('.git-auth')).toBeNull();
    calls.length = 0;

    steps = [
      { op: 'op-1', prompt: { id: 'p1', kind: 'passphrase', text: "Enter passphrase for key '/home/u/.ssh/id_ed25519':" } },
      { op: 'op-1', prompt: { id: 'p2', kind: 'passphrase', text: 'Bad passphrase, try again for /home/u/.ssh/id_ed25519:' } },
      { done: true, ok: true },
    ];
    const done = runRemoteWithAuth('m', ROOT, 'push', { remote: 'origin' });
    await flush();

    expect(q('.git-auth')?.getAttribute('data-kind')).toBe('passphrase');
    const field1 = q<HTMLInputElement>('.git-auth input[type="password"]')!;
    expect(field1).not.toBeNull();
    // Empty submit is disabled for passphrase.
    expect(q<HTMLButtonElement>('.git-auth button[type="submit"]')!.getAttribute('aria-disabled')).toBe('true');

    await act(async () => fillInput(field1, 'wrong'));
    await click(q<HTMLButtonElement>('.git-auth button[type="submit"]')!);
    await flush();

    // Re-prompt clears the previous input and shows the retry text.
    expect(q('.git-auth-prompt-text')?.textContent).toBe('Bad passphrase, try again for /home/u/.ssh/id_ed25519:');
    const field2 = q<HTMLInputElement>('.git-auth input[type="password"]')!;
    expect(field2.value).toBe('');

    await act(async () => fillInput(field2, 'right-passphrase'));
    await click(q<HTMLButtonElement>('.git-auth button[type="submit"]')!);
    await expect(done).resolves.toEqual({});
    await flush();

    expect(q('.git-auth')).toBeNull();
    expect(calls.filter((c) => c.path.endsWith('/p/git/remote')).map((c) => c.body)).toEqual([
      { action: 'push', repo: ROOT, remote: 'origin' },
      { op: 'op-1', id: 'p1', value: 'wrong' },
      { op: 'op-1', id: 'p2', value: 'right-passphrase' },
    ]);
  });

  it('follows expired and replacement prompts and releases the repository write queue without user input', async () => {
    steps = [{ op: 'op-expire', prompt: { id: 'old', kind: 'password', text: 'Password:' } }];
    const first = runGit('m', ROOT, 'pull');
    const next = runGit('m', ROOT, 'fetch');
    await flush();
    expect(q('.git-auth')).not.toBeNull();
    await act(async () => emit({ op: 'op-expire', prompt: null }));
    expect(q('.git-auth')).toBeNull();
    await act(async () => emit({ op: 'op-expire', prompt: { id: 'new', kind: 'other', text: 'Next key' } }));
    expect(q('.git-auth-prompt-text')?.textContent).toBe('Next key');
    steps.push({ done: true, ok: true });
    await act(async () => emit({ done: true, ok: false, code: 'timeout' }));
    expect(await first).toBe(false);
    expect(await next).toBe(true);
    expect(q('.git-auth')).toBeNull();
    expect(calls.filter((c) => c.method === 'POST').map((c) => c.body?.action)).toEqual(['pull', 'fetch']);
  });

  it('masks ALL non-hostkey inputs (passphrase, password, AND other) with type="password" and supports Skip', async () => {
    steps = [
      { op: 'op-2', prompt: { id: 'p-pass', kind: 'password', text: "git@example.com's password:" } },
      { op: 'op-2', prompt: { id: 'p-other', kind: 'other', text: 'Verification code (2FA):' } },
      { done: true, ok: true },
    ];
    const done = runRemoteWithAuth('m', ROOT, 'pull', {});
    await flush();

    // Password kind uses type="password"; Skip sends { decline: true }.
    expect(q('.git-auth')?.getAttribute('data-kind')).toBe('password');
    expect(q<HTMLInputElement>('.git-auth input[type="password"]')).not.toBeNull();
    expect(q<HTMLInputElement>('.git-auth input[type="text"]')).toBeNull();
    await click(q<HTMLButtonElement>('.git-auth button[data-action="skip"]')!);
    await flush();

    // Other kind MUST ALSO use type="password" (matching SshPrompt.tsx:167) and allow submission.
    expect(q('.git-auth')?.getAttribute('data-kind')).toBe('other');
    const otherInput = q<HTMLInputElement>('.git-auth input[type="password"]')!;
    expect(otherInput).not.toBeNull();
    expect(q<HTMLInputElement>('.git-auth input[type="text"]')).toBeNull();
    await act(async () => fillInput(otherInput, '123456'));
    await click(q<HTMLButtonElement>('.git-auth button[type="submit"]')!);
    await expect(done).resolves.toEqual({});

    expect(calls.filter((c) => c.path.endsWith('/p/git/remote')).map((c) => c.body)).toEqual([
      { action: 'pull', repo: ROOT },
      { op: 'op-2', id: 'p-pass', decline: true },
      { op: 'op-2', id: 'p-other', value: '123456' },
    ]);
  });

  it('focuses Cancel by default on hostkey prompts, prevents Enter approval, and sends exact fingerprint on Trust click', async () => {
    steps = [
      {
        op: 'op-hk',
        prompt: {
          id: 'hk-1',
          kind: 'hostkey',
          text: 'The authenticity of host...',
          host: 'github.com',
          fingerprint: FP,
        },
      },
      { done: true, ok: true },
    ];
    const done = runRemoteWithAuth('m', ROOT, 'fetch', { remote: 'origin' });
    await flush();

    expect(q('.git-auth')?.getAttribute('data-kind')).toBe('hostkey');
    expect(q('.git-auth input')).toBeNull();
    expect(q('.git-auth-hostkey-fp')?.textContent).toBe(FP);
    // Cancel MUST have focus by default so Enter alone cannot trust a host key.
    const cancelBtn = q<HTMLButtonElement>('.git-auth button[data-action="cancel"]')!;
    expect(document.activeElement).toBe(cancelBtn);
    // Dialog is not a form (no onSubmit) on hostkey prompts.
    expect(q('.git-auth')?.tagName).toBe('DIV');

    await click(q<HTMLButtonElement>('.git-auth button[data-action="trust"]')!);
    await expect(done).resolves.toEqual({});

    expect(calls.filter((c) => c.path.endsWith('/p/git/remote')).map((c) => c.body)).toEqual([
      { action: 'fetch', repo: ROOT, remote: 'origin' },
      { op: 'op-hk', id: 'hk-1', acceptHostKey: FP },
    ]);
  });

  it('cancelling suppresses error toast and sends DELETE /remote/:op; auth_required toast offers Open Terminal', async () => {
    // 1. Cancel via dialog -> DELETE /remote/:op, runGit returns false with NO error toast.
    steps = [{ op: 'op-cancel', prompt: { id: 'p1', kind: 'passphrase', text: 'Enter passphrase:' } }];
    const cancelRun = runGit('m', ROOT, 'push', {});
    await flush();
    await click(q<HTMLButtonElement>('.git-auth button[data-action="cancel"]')!);
    expect(await cancelRun).toBe(false);
    await flush();
    expect(calls.some((c) => c.method === 'DELETE' && c.path.endsWith('/p/git/remote/op-cancel'))).toBe(true);
    expect(useStore.getState().toasts).toEqual([]);
    expect(useGitAuth.getState().queue).toEqual([]);

    // 2. auth_required failure -> error toast includes Open Terminal action wired to terms.run + actions.focusPane.
    steps = [{ done: true, ok: false, code: 'auth_required', message: 'denied', detail: 'Permission denied (publickey).' }];
    const runSpy = vi.spyOn(terms, 'run').mockResolvedValue('term-1');
    const focusSpy = vi.spyOn(actions, 'focusPane').mockImplementation(() => {});
    expect(await runGit('m', ROOT, 'push', {})).toBe(false);
    const toast = useStore.getState().toasts.at(-1);
    expect(toast?.kind).toBe('error');
    expect(toast?.msg).toContain('Permission denied (publickey).');
    expect(toast?.action?.label).toBe(t('git.auth.openTerminal'));
    toast!.action!.run();
    await flush();
    expect(runSpy).toHaveBeenCalledWith('m', { cwd: ROOT }, expect.any(Function));
    expect(focusSpy).toHaveBeenCalledWith('m', 'term-1');
  });

  it('sends cancelRemote on non-abort step errors (except op_gone) to avoid leaking hub/machine ops', async () => {
    const baseFetch = globalThis.fetch;
    let failNext = false;
    let failCode = 'host_key_mismatch';
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://x');
      if (init?.method === 'POST' && url.pathname.endsWith('/p/git/remote') && failNext) {
        failNext = false;
        return new Response(JSON.stringify({ error: failCode, message: failCode }), { status: 409 });
      }
      return baseFetch(input, init);
    });

    // Non-abort host_key_mismatch error -> sends DELETE /remote/op-leak.
    steps = [{ op: 'op-leak', prompt: { id: 'p1', kind: 'passphrase', text: 'Enter passphrase:' } }];
    const run1 = runRemoteWithAuth('m', ROOT, 'push', {}).catch((e: unknown) => e);
    await flush();
    failNext = true;
    const field1 = q<HTMLInputElement>('.git-auth input[type="password"]')!;
    await act(async () => fillInput(field1, 'pw'));
    await click(q<HTMLButtonElement>('.git-auth button[type="submit"]')!);
    expect(await run1).toMatchObject({ code: 'host_key_mismatch' });
    await flush();
    expect(calls.some((c) => c.method === 'DELETE' && c.path.endsWith('/p/git/remote/op-leak'))).toBe(true);

    // op_gone error -> hub already ended the op, no redundant DELETE.
    calls.length = 0;
    steps = [{ op: 'op-gone', prompt: { id: 'p2', kind: 'passphrase', text: 'Enter passphrase:' } }];
    failCode = 'op_gone';
    const run2 = runRemoteWithAuth('m', ROOT, 'push', {}).catch((e: unknown) => e);
    await flush();
    failNext = true;
    const field2 = q<HTMLInputElement>('.git-auth input[type="password"]')!;
    await act(async () => fillInput(field2, 'pw'));
    await click(q<HTMLButtonElement>('.git-auth button[type="submit"]')!);
    await act(async () => emit({ done: true, ok: false, code: 'timeout' }));
    expect(await run2).toMatchObject({ code: 'timeout' });
    await flush();
    expect(calls.some((c) => c.method === 'DELETE' && c.path.endsWith('/p/git/remote/op-gone'))).toBe(false);
  });

  it('bindGitAuth cancels active prompts on deactivation, access change, disconnect, machine removal, and in-place replacement', async () => {
    const startBound = () => {
      const disposers: Array<() => void> = [];
      bindGitAuth({ onDeactivate: (fn: () => void) => disposers.push(fn) } as never);
      return () => {
        while (disposers.length) disposers.pop()!();
      };
    };

    const startPrompt = async (op: string, m = 'm') => {
      steps = [{ op, prompt: { id: `p-${op}`, kind: 'passphrase', text: 'Enter passphrase:' } }];
      const done = runRemoteWithAuth(m, ROOT, 'fetch', {}).catch((e: unknown) => e);
      await flush();
      expect(useGitAuth.getState().queue).toHaveLength(1);
      return { done };
    };

    // 1. Deactivation cancels active op.
    const dispose1 = startBound();
    const p1 = await startPrompt('op-deact');
    await act(async () => dispose1());
    expect(await p1.done).toMatchObject({ code: 'cancelled' });
    expect(calls.some((c) => c.method === 'DELETE' && c.path.endsWith('/p/git/remote/op-deact'))).toBe(true);

    const dispose2 = startBound();
    try {
      // 2. Access change cancels active op.
      const p2 = await startPrompt('op-access');
      await act(async () => notifyAccessChanged({ kind: 'revoked' }));
      expect(await p2.done).toMatchObject({ code: 'cancelled' });
      expect(calls.some((c) => c.method === 'DELETE' && c.path.endsWith('/p/git/remote/op-access'))).toBe(true);

      // 3. Hub disconnect cancels active op.
      const p3 = await startPrompt('op-disc');
      await act(async () => useStore.setState({ connected: false }));
      expect(await p3.done).toMatchObject({ code: 'cancelled' });
      expect(calls.some((c) => c.method === 'DELETE' && c.path.endsWith('/p/git/remote/op-disc'))).toBe(true);
      await act(async () => useStore.setState({ connected: true }));

      // 4. In-place machine target replacement cancels ONLY that machine's op.
      await act(async () => useStore.setState({ machines: { m: readyMachine('m'), other: readyMachine('other') } }));
      steps = [{ op: 'op-keep', prompt: { id: 'p-keep', kind: 'passphrase', text: 'Keep:' } }];
      const pKeep = runRemoteWithAuth('other', ROOT, 'fetch', {}).catch((e: unknown) => e);
      await flush();
      steps = [{ op: 'op-repl', prompt: { id: 'p-repl', kind: 'passphrase', text: 'Replace:' } }];
      const pRepl = runRemoteWithAuth('m', ROOT, 'fetch', {}).catch((e: unknown) => e);
      await flush();
      await act(async () =>
        useStore.setState((s) => ({
          machines: { ...s.machines, m: { ...s.machines.m!, target: 'user@different-host' } },
        })),
      );
      expect(await pRepl).toMatchObject({ code: 'cancelled' });
      expect(calls.some((c) => c.method === 'DELETE' && c.path.endsWith('/p/git/remote/op-repl'))).toBe(true);
      expect(calls.some((c) => c.method === 'DELETE' && c.path.endsWith('/p/git/remote/op-keep'))).toBe(false);

      // 5. Machine removal cancels its op.
      await act(async () =>
        useStore.setState((s) => {
          const machines = { ...s.machines };
          delete machines.other;
          return { machines };
        }),
      );
      expect(await pKeep).toMatchObject({ code: 'cancelled' });
      expect(calls.some((c) => c.method === 'DELETE' && c.path.endsWith('/p/git/remote/op-keep'))).toBe(true);
    } finally {
      await act(async () => dispose2());
    }
  });
});
