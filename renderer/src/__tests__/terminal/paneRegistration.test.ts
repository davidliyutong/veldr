import { setClientScope, forgetClientScope } from '@workspace/client-core/clientScope';
import { expect, it, vi } from 'vitest';
import { capturePane, paneHandle, registerPane, waitForPane, withPane, type PaneHandle } from '@workspace/terminal/panes';
import { onPrelude, setPrelude, preludeOf } from '@workspace/terminal/preludes';

it('a reentrant mount retires queued calls and the first disposer even with the same handle', () => {
  const h: PaneHandle = { focus: vi.fn(), paste: vi.fn(), openFind: vi.fn(), type: vi.fn(), screenText: () => '' };
  let captured: ReturnType<typeof capturePane> | undefined;
  let release: (() => void) | undefined;
  withPane('m', 't', () => {
    captured = capturePane('m', 't');
    release = registerPane('m', 't', h);
  });
  withPane('m', 't', (pane) => pane.paste('stale'));
  const first = registerPane('m', 't', h);
  try {
    first();
    expect(captured).toBeDefined();
    expect(captured?.()).toBeUndefined();
    expect(h.paste).not.toHaveBeenCalled();
    expect(paneHandle('m', 't')).toBe(h);
  } finally {
    release?.();
    first();
  }
  expect(paneHandle('m', 't')).toBeUndefined();
});

it('one prelude listener can cancel another without dropping a new registration of the same callback', () => {
  const read = vi.fn();
  const stop = onPrelude('m', 't', () => cancel());
  const cancel = onPrelude('m', 't', read);
  const current = onPrelude('m', 't', read);
  try {
    setPrelude('m', 't', new Uint8Array([1]));
    expect(read).toHaveBeenCalledTimes(1);
    cancel();
    setPrelude('m', 't', undefined);
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    stop();
    cancel();
    current();
    setPrelude('m', 't', undefined);
  }
});

it('never delivers pending input or history across a hub switch, even after returning', async () => {
  const h: PaneHandle = { focus: vi.fn(), paste: vi.fn(), openFind: vi.fn(), type: vi.fn(), screenText: () => '' };
  const waiting = vi.fn();
  try {
    setClientScope('account/one');
    withPane('m', 't', waiting);
    const mount = waitForPane('m', 't', 5000);
    const old = registerPane('m', 'old', h);
    const captured = capturePane('m', 'old');
    setPrelude('m', 't', new Uint8Array([1]));
    setClientScope('account/two');
    expect(await mount).toBeUndefined();
    const release = registerPane('m', 't', h);
    expect(waiting).not.toHaveBeenCalled();
    expect(preludeOf('m', 't')).toBeUndefined();
    setClientScope('account/one');
    expect(paneHandle('m', 't')).toBeUndefined();
    expect(captured()).toBeUndefined();
    old();
    registerPane('m', 't', h)();
    expect(waiting).not.toHaveBeenCalled();
    forgetClientScope('account/one');
    expect(preludeOf('m', 't')).toBeUndefined();
    registerPane('m', 't', h)();
    expect(waiting).not.toHaveBeenCalled();
    release();
  } finally {
    forgetClientScope('account/one');
    forgetClientScope('account/two');
    setClientScope('');
  }
});
