import { useHubPlugins } from '../../../../renderer/src/core/hubPlugins';
export function localSpeech(on: boolean) {
  useHubPlugins.setState({
    local: { bootId: 'local', revision: (useHubPlugins.getState().local?.revision ?? 0) + 1, available: on ? { speech: 1 } : {} },
  });
}
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { builtinDefaults, useSettings, type SettingValue } from '@host/settings';
import { AI_TASKS, AI_TEXT_TASKS, type AiStatusResponse, type AiTextTask } from '../../shared/contract';

export const notConfigured = { ready: false, provider: '', model: '', reason: 'not_configured', cloud: false };

/** The status route reports every task, even those without a chosen model. */
export function aiStatus(
  enabled: readonly AiTextTask[] = AI_TEXT_TASKS,
  overrides: Partial<AiStatusResponse['tasks']> = {},
): AiStatusResponse {
  const tasks = {} as AiStatusResponse['tasks'];
  for (const kind of AI_TASKS) tasks[kind] = { ...notConfigured };
  for (const kind of enabled) tasks[kind] = { ready: true, provider: 'openai', model: 'gpt-4.1-mini', cloud: true };
  return {
    tasks: { ...tasks, ...overrides },
    engines: { llama: { available: false }, speech: { available: false } },
    runtime: { platform: 'darwin-arm64', supported: true, version: 'v0.1.0', state: 'bundled', canInstall: false, canRemove: false },
    models: [],
    cache: { entries: 0, bytes: 0, maxBytes: 1 << 30, ttlDays: 30 },
  };
}

export function seedSettings(overrides: Record<string, SettingValue> = {}) {
  const values: Record<string, { value: SettingValue; source: 'default' | 'global' }> = {};
  for (const [k, value] of Object.entries(builtinDefaults)) values[k] = { value, source: 'default' };
  for (const [k, value] of Object.entries(overrides)) values[k] = { value, source: 'global' };
  useSettings.setState({ values });
  localSpeech(!!overrides['purpose.ai.speech']);
}

export let host: HTMLElement;
export let root: Root;

export function mountRoot(tag: 'div' | 'footer' = 'div') {
  host = document.createElement(tag);
  document.body.append(host);
  root = createRoot(host);
}

export const render = (node: ReactNode) => act(async () => root.render(node));

export async function unmountRoot() {
  try {
    await act(async () => root.unmount());
  } finally {
    host.remove();
  }
}

export const flush = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

export async function waitUntil(assert: () => void) {
  for (let attempt = 1; ; attempt++) {
    await flush();
    try {
      assert();
      return;
    } catch (error) {
      if (attempt >= 200) throw error;
    }
  }
}
