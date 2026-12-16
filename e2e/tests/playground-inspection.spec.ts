import { test, expect } from '@playwright/test';
import { launchPlayground } from '../harness/playgroundInspection';
import type { PlaygroundResult, Target } from '../harness/playgroundProtocol';

function target(result: PlaygroundResult): Target {
  if (!result.ok) throw Error(result.error);
  return 'windows' in result ? result.windows[0]! : result.target;
}

test('the synthetic page cannot inherit grants or targets from another session', async () => {
  const options = { capture: false, interact: false };
  const plain = await launchPlayground(options);
  try {
    const id = target(await plain.request({ op: 'window.list' }));
    options.capture = options.interact = true;
    for (const op of ['sample.capture', 'sample.focus', 'sample.expand', 'sample.collapse']) {
      expect(await plain.request({ op, ...id })).toEqual({ ok: false, error: 'forbidden' });
    }
    await plain.mcp({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    const tools = await plain.mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(JSON.stringify(tools)).not.toMatch(/capture_playground|expand_playground/);
    const other = await launchPlayground({ capture: true, fixture: 'narrow', scene: 'wide' });
    try {
      expect(await other.request({ op: 'sample.capture', ...id })).toEqual({ ok: false, error: 'stale_target' });
      const own = target(await other.request({ op: 'window.list' }));
      expect(await other.request({ op: 'sample.expand', ...own })).toEqual({ ok: false, error: 'forbidden' });
      for (const extra of [
        { selector: 'body' },
        { url: 'https://example.invalid' },
        { script: 'anything' },
        { capture: true },
        { path: 'x' },
      ]) {
        expect(await other.request({ op: 'sample.capture', ...own, ...extra })).toEqual({ ok: false, error: 'invalid_request' });
      }
      const pending = other.request({ op: 'sample.capture', ...own });
      expect(await other.request({ op: 'window.list' })).toEqual({ ok: false, error: 'unavailable' });
      other.revoke();
      expect(await pending).toEqual({ ok: false, error: 'unavailable' });
      expect(await other.request({ op: 'window.list' })).toEqual({ ok: false, error: 'unavailable' });
    } finally {
      await other.close();
    }
    expect(await plain.request({ op: 'sample.read', ...id })).toMatchObject({ ok: true, state: { expanded: false } });
  } finally {
    await plain.close();
  }
});

test('a focused long command can be inspected, expanded and collapsed without arbitrary input', async ({}, info) => {
  const sample = await launchPlayground({ capture: true, interact: true, fixture: 'narrow', scene: 'wide' });
  try {
    const id = target(await sample.request({ op: 'window.list' }));
    const focused = await sample.request({ op: 'sample.focus', ...id });
    expect(focused).toMatchObject({ ok: true, state: { hint: true, focused: true, expanded: false } });
    expect(await sample.request({ op: 'sample.expand', ...id })).toEqual({ ok: false, error: 'stale_target' });
    await sample.mcp({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    const snap = await sample.mcp({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'capture_playground', arguments: target(focused) },
    });
    if (!snap || !('result' in snap)) throw Error('missing MCP reply');
    const { content } = snap.result as { content: Array<{ type: string; data: string; mimeType: string }> };
    expect(content[1]).toMatchObject({ type: 'image', mimeType: 'image/png' });
    const image = Buffer.from(content[1].data, 'base64');
    expect(image.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect([image.readUInt32BE(16), image.readUInt32BE(20)]).toEqual([390, 640]);
    await info.attach('synthetic-hint', { body: image, contentType: 'image/png' });
    const expanded = await sample.request({ op: 'sample.expand', ...target(focused) });
    expect(expanded).toMatchObject({ ok: true, state: { expanded: true } });
    const collapsed = await sample.request({ op: 'sample.collapse', ...target(expanded) });
    expect(collapsed).toMatchObject({ ok: true, state: { expanded: false, hint: false } });
    const capture = await sample.request({ op: 'sample.capture', ...target(collapsed) });
    expect(capture.ok && 'png' in capture && !!capture.png).toBe(true);
    expect(await sample.request({ op: 'sample.focus', ...target(collapsed) })).toMatchObject({
      ok: true,
      state: { focused: true, hint: true },
    });
  } finally {
    await sample.close();
  }
});

test('actions alone never return pixels', async () => {
  const sample = await launchPlayground({ interact: true, scene: 'multiline' });
  try {
    const id = target(await sample.request({ op: 'window.list' }));
    const next = await sample.request({ op: 'sample.expand', ...id });
    expect(next).toMatchObject({ ok: true, state: { expanded: true } });
    expect(next).not.toHaveProperty('png');
    expect(await sample.request({ op: 'sample.capture', ...target(next) })).toEqual({ ok: false, error: 'forbidden' });
  } finally {
    await sample.close();
  }
});
