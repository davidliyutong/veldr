// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://veldr.localhost/"}
//
// Desktop host integration for Markdown: MachineImage media cache fetches,
// plugin-contributed path menu entries, and repo-wide stylesheet table wrapping.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';
import '../../app/desktopHosts';
import { Markdown } from '@workspace/session-views/markdown/Markdown';
import { loadMarkdownPackages } from '@workspace/session-views/markdown/packages';
import { isItem, useMenu } from '@workspace/ui/contextMenu';
import { definePlugins } from '../../plugin-host/registry';
import { pathMenuPlugin } from '../fixtures';
import { t } from '../../i18n';

const ui = withTestRoot();

beforeAll(async () => {
  await loadMarkdownPackages();
});

afterEach(() => {
  ui.unmount();
  useMenu.setState({ menu: undefined });
  definePlugins([]);
  vi.unstubAllGlobals();
});

const fsModule = 'node:fs';
const fs = (await import(/* @vite-ignore */ fsModule)) as {
  readFileSync(p: string, enc: 'utf8'): string;
  readdirSync(p: string, o: { recursive: true }): string[];
};

const cssRules = (css: string) =>
  [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}@]+)\{([^{}]+)\}/g)].map((m) => ({
    selector: m[1].trim(),
    body: m[2],
  }));

describe('Markdown desktop host integration', () => {
  it('fetches relative document images through desktop MachineImage media cache', async () => {
    const asked: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const u = new URL(input, 'http://hub');
        asked.push(`${u.pathname}?path=${encodeURIComponent(u.searchParams.get('path') ?? '')}`);
        return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { ETag: 'W/"3-1"' } });
      }),
    );
    await ui.renderAsync(createElement(Markdown, { text: '![c](pic.png)', base: { m: 'box', dir: '/home/u' } }));
    const img = ui.host.querySelector('img')!;
    expect(img).not.toBeNull();
    expect(asked).toEqual(['/api/m/box/file?path=%2Fhome%2Fu%2Fpic.png']);
    await vi.waitFor(() => expect(img.getAttribute('src')).toMatch(/^blob:/));
  });

  it('includes plugin-contributed path menu entries on right-clicked file links', async () => {
    const onOpenPath = vi.fn();
    definePlugins([pathMenuPlugin]);
    await ui.renderAsync(
      createElement(Markdown, {
        text: 'Inline `src/baz.ts:9:2`',
        base: { m: 'box', dir: '/home/u/proj', home: '/home/u' },
        onOpenPath: onOpenPath as (path: string) => void,
      }),
    );
    const inlineLink = [...ui.host.querySelectorAll('a')].find((el) => el.textContent === 'src/baz.ts:9:2')!;
    expect(inlineLink).toBeTruthy();
    act(() => {
      inlineLink.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 20 }));
    });
    const menuLabels = (useMenu.getState().menu?.entries ?? []).filter(isItem).map((e) => e.label);
    expect(menuLabels).toEqual([t('conversation.menu.openFile'), 'box:/home/u/proj/src/baz.ts:9:2', t('conversation.menu.copyPath')]);
  });

  it('wraps Markdown tables alike on every surface: no stylesheet keeps them on one line', () => {
    const markdownCss = '../packages/session-views/src/markdown/markdown.css';
    const sheets = ['src', '../packages/session-views/src', '../packages/ui/src', '../plugins']
      .flatMap((dir) => fs.readdirSync(dir, { recursive: true }).map((f) => dir + '/' + f.replace(/\\/g, '/')))
      .filter((f) => f.endsWith('.css') && f !== markdownCss);
    expect(sheets.length).toBeGreaterThan(0);
    for (const file of sheets) {
      for (const r of cssRules(fs.readFileSync(file, 'utf8'))) {
        if (!/\.markdown\b[^,]*\b(?:table|th|td)\b/.test(r.selector)) continue;
        expect(`${file}: ${r.selector} { ${r.body.trim()} }`).not.toMatch(/max-content|nowrap|display:\s*block/);
      }
    }
  });
});
