import { fillInput } from '@workspace/ui/testing/input';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { vi } from 'vitest';
import { t } from '@host/i18n';
import { useSettings } from '@host/settings';
import { useStore } from '../../../../renderer/src/state/store';
import { settle } from '@test/hub';
import { inPanel } from '@test/panel';
import { GitPanel } from '../GitPanel';
import { resetGitWork } from '../gitWork';
import { forgetPanels } from '../memory';
import { forgetRepos, useGit } from '../state';

export const ROOT = '/home/u/repo';
export const shownRepo = (host: HTMLElement) => host.querySelector<HTMLElement>('.git-branch')?.dataset.repo?.split('/').pop();
export const repoPick = (host: HTMLElement) =>
  host.querySelector<HTMLButtonElement>(`[data-panel-header] button[aria-label="${t('git.repository')}"]`)!;

export async function flush() {
  for (let i = 0; i < 4; i++) await act(async () => settle());
}

export function resetPanel() {
  forgetRepos();
  forgetPanels();
  resetGitWork();
  useStore.setState({ panelScopes: {}, connected: true, toasts: [] });
  useGit.setState({ repos: {} });
}

/** Mounts the real panel under the workbench header. A remount retains
 * repository state, while a reload starts from browser storage. */
export function gitPanel() {
  const host = document.createElement('div');
  let root: Root | undefined;
  const unmount = async () => {
    if (root) await act(async () => root!.unmount());
    root = undefined;
    host.remove();
  };
  const mount = async () => {
    if (root) await unmount();
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(inPanel(GitPanel)));
    if (!vi.isFakeTimers()) await flush();
  };
  const reload = async () => {
    await unmount();
    forgetPanels();
    await mount();
  };
  const cleanup = async () => {
    await unmount();
    vi.unstubAllGlobals();
    useSettings.setState((st) => {
      const values = { ...st.values };
      delete values['git.changesView'];
      delete values['git.untrackedChanges'];
      delete values['git.confirmCommitAll'];
      return { values };
    });
  };
  const button = (label: string, within: ParentNode = host) =>
    [...within.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.getAttribute('aria-label') === label || b.textContent?.trim() === label,
    );
  const showTab = (tab: 'changes' | 'history' | 'stashes' | 'remotes') =>
    act(async () => host.querySelector<HTMLButtonElement>(`[role="tab"][data-value="${tab}"]`)!.click());
  const box = () => host.querySelector<HTMLTextAreaElement>('.git-message')!;
  const amend = () => host.querySelector<HTMLInputElement>('.git-amend input')!;
  const type = (text: string) => fillInput(box(), text);
  return { host, mount, unmount, reload, cleanup, button, showTab, box, amend, type };
}
