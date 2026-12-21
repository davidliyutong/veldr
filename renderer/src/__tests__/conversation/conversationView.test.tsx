// @vitest-environment jsdom
// Desktop host integration for Conversation: chat.minimap setting and desktop MachineImage media cache.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { withTestRoot } from '@test/teardown';
import '../../app/desktopHosts';
import { Conversation } from '@workspace/session-views/conversation/Conversation';
import { loadMarkdownPackages } from '@workspace/session-views/markdown/packages';
import type { SourceEvent } from '@workspace/conversation/model';
import type { ChatSource } from '@workspace/conversation/source';
import { minimapEnabled } from '../../conversation/settings';

const ui = withTestRoot();

beforeAll(async () => {
  await loadMarkdownPackages();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Conversation desktop host integration', () => {
  it('enables the minimap unless chat.minimap is explicitly off', () => {
    expect(minimapEnabled({})).toBe(true);
    expect(minimapEnabled({ 'chat.minimap': { value: false } } as never)).toBe(false);
    expect(minimapEnabled({ 'chat.minimap': { value: true } } as never)).toBe(true);
  });

  it('loads relative Markdown images through the desktop MachineImage media cache', async () => {
    const asked: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        asked.push(input);
        return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { ETag: 'W/"3-1"' } });
      }),
    );
    const source: ChatSource = {
      id: 'desktop-img',
      subscribe(fn: (e: SourceEvent) => void) {
        fn({
          seq: 1,
          t: 'update',
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'm1',
            content: { type: 'text', text: '<img src="./plot.png" alt="Plot" width="240">' },
          },
        });
        return () => {};
      },
      send: async () => {},
      cancel: async () => {},
      respond: async () => {},
      answer: async () => {},
      setConfig: async () => {},
      cancelQueued: async () => {},
      compact: async () => {},
    };
    await ui.renderAsync(<Conversation source={source} kind="claude" base={{ m: 'box', dir: '/home/u/proj' }} />);
    await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
    const img = ui.host.querySelector('.conv-agent .markdown img')!;
    expect(img).not.toBeNull();
    await vi.waitFor(() => expect(img.getAttribute('src')).toMatch(/^blob:/));
    expect(asked[0]).toMatch(/^\/api\/m\/box\/file\?path=%2Fhome%2Fu%2Fproj%2Fplot\.png&/);
  });
});
