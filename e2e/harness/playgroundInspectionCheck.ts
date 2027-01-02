// Synthetic Playground inspection security & interaction checks run as part of
// `make playground PLAYGROUND_ARGS='--check'` (zero Hub/Electron build needed).
// Migrated verbatim from e2e/tests/playground-inspection.spec.ts.

import assert from 'node:assert/strict';
import { launchPlayground } from './playgroundInspection.ts';
import type { PlaygroundResult, Target } from './playgroundProtocol.ts';

function target(result: PlaygroundResult): Target {
  if (!result.ok) throw Error(result.error);
  return 'windows' in result ? result.windows[0]! : result.target;
}

export async function runPlaygroundInspectionChecks(): Promise<void> {
  // 1. Grant isolation, stale target rejection, schema validation, and revocation.
  {
    const options = { capture: false, interact: false };
    const plain = await launchPlayground(options);
    try {
      const id = target(await plain.request({ op: 'window.list' }));
      options.capture = options.interact = true;
      for (const op of ['sample.capture', 'sample.focus', 'sample.expand', 'sample.collapse']) {
        assert.deepEqual(await plain.request({ op, ...id }), { ok: false, error: 'forbidden' });
      }
      await plain.mcp({ jsonrpc: '2.0', id: 1, method: 'initialize' });
      const tools = await plain.mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      assert.doesNotMatch(JSON.stringify(tools), /capture_playground|expand_playground/);
      const other = await launchPlayground({ capture: true, fixture: 'narrow', scene: 'wide' });
      try {
        assert.deepEqual(await other.request({ op: 'sample.capture', ...id }), { ok: false, error: 'stale_target' });
        const own = target(await other.request({ op: 'window.list' }));
        assert.deepEqual(await other.request({ op: 'sample.expand', ...own }), { ok: false, error: 'forbidden' });
        for (const extra of [
          { selector: 'body' },
          { url: 'https://example.invalid' },
          { script: 'anything' },
          { capture: true },
          { path: 'x' },
        ]) {
          assert.deepEqual(await other.request({ op: 'sample.capture', ...own, ...extra }), { ok: false, error: 'invalid_request' });
        }
        const pending = other.request({ op: 'sample.capture', ...own });
        assert.deepEqual(await other.request({ op: 'window.list' }), { ok: false, error: 'unavailable' });
        other.revoke();
        assert.deepEqual(await pending, { ok: false, error: 'unavailable' });
        assert.deepEqual(await other.request({ op: 'window.list' }), { ok: false, error: 'unavailable' });
      } finally {
        await other.close();
      }
      const read = await plain.request({ op: 'sample.read', ...id });
      assert.equal(read.ok, true);
      assert.equal('state' in read && read.state.expanded, false);
    } finally {
      await plain.close();
    }
    console.log('PASS playground-inspection grant-isolation');
  }

  // 2. Focus, stale target after focus, MCP capture PNG dimensions, expand/collapse.
  {
    const sample = await launchPlayground({ capture: true, interact: true, fixture: 'narrow', scene: 'wide' });
    try {
      const id = target(await sample.request({ op: 'window.list' }));
      const focused = await sample.request({ op: 'sample.focus', ...id });
      assert.equal(focused.ok, true);
      assert.ok('state' in focused);
      assert.deepEqual(
        { hint: focused.state.hint, focused: focused.state.focused, expanded: focused.state.expanded },
        { hint: true, focused: true, expanded: false },
      );
      assert.deepEqual(await sample.request({ op: 'sample.expand', ...id }), { ok: false, error: 'stale_target' });
      await sample.mcp({ jsonrpc: '2.0', id: 1, method: 'initialize' });
      const snap = await sample.mcp({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'capture_playground', arguments: target(focused) },
      });
      if (!snap || !('result' in snap)) throw Error('missing MCP reply');
      const { content } = snap.result as { content: Array<{ type: string; data: string; mimeType: string }> };
      assert.equal(content[1]?.type, 'image');
      assert.equal(content[1]?.mimeType, 'image/png');
      const image = Buffer.from(content[1].data, 'base64');
      assert.equal(image.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      assert.deepEqual([image.readUInt32BE(16), image.readUInt32BE(20)], [390, 640]);
      const expanded = await sample.request({ op: 'sample.expand', ...target(focused) });
      assert.equal(expanded.ok, true);
      assert.equal('state' in expanded && expanded.state.expanded, true);
      const collapsed = await sample.request({ op: 'sample.collapse', ...target(expanded) });
      assert.equal(collapsed.ok, true);
      assert.equal('state' in collapsed && collapsed.state.expanded, false);
      assert.equal('state' in collapsed && collapsed.state.hint, false);
      const capture = await sample.request({ op: 'sample.capture', ...target(collapsed) });
      assert.equal(capture.ok && 'png' in capture && Boolean(capture.png), true);
      const refocused = await sample.request({ op: 'sample.focus', ...target(collapsed) });
      assert.equal(refocused.ok, true);
      assert.equal('state' in refocused && refocused.state.focused, true);
      assert.equal('state' in refocused && refocused.state.hint, true);
    } finally {
      await sample.close();
    }
    console.log('PASS playground-inspection focus-capture-expand');
  }

  // 3. Actions alone never return pixels.
  {
    const sample = await launchPlayground({ interact: true, scene: 'multiline' });
    try {
      const id = target(await sample.request({ op: 'window.list' }));
      const next = await sample.request({ op: 'sample.expand', ...id });
      assert.equal(next.ok, true);
      assert.equal('state' in next && next.state.expanded, true);
      assert.equal('png' in next, false);
      assert.deepEqual(await sample.request({ op: 'sample.capture', ...target(next) }), { ok: false, error: 'forbidden' });
    } finally {
      await sample.close();
    }
    console.log('PASS playground-inspection interact-no-pixels');
  }
}

if (import.meta.main) {
  await runPlaygroundInspectionChecks();
}
