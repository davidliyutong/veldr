// Shared DOM root and ordered cleanup helper for package unit tests.
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach } from 'vitest';

export function withTestRoot() {
  let host: HTMLDivElement;
  let root: Root | undefined;
  beforeEach(() => {
    host = document.body.appendChild(document.createElement('div'));
  });
  const draw = (node: ReactNode) => (root ??= createRoot(host)).render(node);
  const unmount = () =>
    act(() => {
      root?.unmount();
      root = undefined;
    });
  afterEach(() => teardown(unmount, () => host.remove()));
  return {
    get host() {
      return host;
    },
    draw,
    render: (node: ReactNode) => act(() => draw(node)),
    renderAsync: (node: ReactNode) => act(async () => draw(node)),
    unmount,
  };
}

export async function teardown(...steps: ReadonlyArray<() => unknown>): Promise<void> {
  const errors: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (e) {
      errors.push(e);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, `${errors.length} cleanup steps failed`);
}
