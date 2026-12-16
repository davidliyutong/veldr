// A test's cleanup as steps that each run whatever the others do. Vitest runs
// a suite's afterEach hooks one after another and stops at the first that
// throws, so one step that fails (an unmount whose effects throw) would leave
// the fake clock or a stubbed global to the tests after it, which then fail
// for no fault of their own.

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach } from 'vitest';

/** A fresh DOM root per test. Rendering after unmount starts a new tree
 * on the same host, as when a pane is reopened. */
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
    // Inside an existing act block that also changes external stores.
    draw,
    render: (node: ReactNode) => act(() => draw(node)),
    // Subscriptions can deliver their first snapshot in a microtask during mount.
    renderAsync: (node: ReactNode) => act(async () => draw(node)),
    unmount,
  };
}

/** Runs every step in order, each also when one before it failed, then
 * throws the first failure (all of them when several failed). */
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
