// @vitest-environment jsdom
// Desktop host integration for TermPane context menus (surfaceMenu + selectionActions).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fsModule = 'node:fs';
const fs = (await import(/* @vite-ignore */ fsModule)) as { readFileSync(p: string): Uint8Array<ArrayBuffer> };
const cwd = (globalThis as unknown as { process: { cwd(): string } }).process.cwd();

import { vtFromBytes } from '@workspace/terminal/vt/module';
const vt = vtFromBytes(fs.readFileSync(`${cwd}/../packages/terminal/src/vt/ghostty-vt.wasm`));

vi.mock('@workspace/terminal/vt/module', async (actual) => {
  const real = await actual<typeof import('@workspace/terminal/vt/module')>();
  return { ...real, loadVt: () => Promise.resolve(vt) };
});
vi.mock('@workspace/terminal/vt/renderer', async (actual) => {
  const real = await actual<typeof import('@workspace/terminal/vt/renderer')>();
  return {
    ...real,
    createRenderer: (_canvas: unknown, _prefer: unknown, translucent = false) => ({
      kind: 'webgl' as const,
      translucent,
      setMetrics() {},
      invalidate() {},
      render() {},
      resize() {},
      dispose() {},
    }),
  };
});
vi.mock('@workspace/terminal/vt/atlas', async (actual) => {
  const real = await actual<typeof import('@workspace/terminal/vt/atlas')>();
  return {
    ...real,
    measureCell: (_ctx: unknown, o: { fontWeight: 400 | 500 }, dpr: number) => ({
      cw: 8,
      ch: 16,
      fontPx: 13,
      family: 'monospace',
      weight: o.fontWeight,
      baseline: 12,
      dpr,
    }),
  };
});

import '../../app/desktopHosts';
import type { AttachOptions, StreamHandler } from '@workspace/terminal/connection';
import { TermPane, type PaneOptions, type TermLink } from '@workspace/terminal/vt/pane';
import { Terminal } from '@workspace/terminal/vt/terminal';
import { appearanceOf } from '../../core/appearance';
import { getPrefs } from '../../core/prefs';
import { isItem, useMenu } from '@workspace/ui/contextMenu';
import { registerSelectionAction, type SelectionContext } from '../../actions/selectionActions';
import { t } from '../../i18n';

const enc = (s: string) => new TextEncoder().encode(s);
const NEW_SHELL = '\x1b[H\x1b[2J';

class StubLink implements TermLink {
  handler?: StreamHandler;
  written: string[] = [];
  connected = true;
  attach(_o: AttachOptions, handler: StreamHandler) {
    this.handler = handler;
    return Promise.resolve(1);
  }
  write(_s: number, data: Uint8Array) {
    this.written.push(new TextDecoder().decode(data));
  }
  ack() {}
  resize() {}
  focus() {}
  detach() {}
  options(): PaneOptions {
    return {
      m: 'a',
      address: 't1',
      connection: this,
      onConnection: () => () => {},
      appKey: () => false,
      activate: () => {},
      linkContext: () => ({ m: 'a', pane: 't1' }),
      mathHover: () => false,
      copyOnSelect: () => false,
      scrollback: () => 1000,
      setTitle: () => {},
      onFind: () => {},
      onClosed: () => {},
      onBell: () => {},
    };
  }
}

function lines(term: Terminal): string[] {
  term.selectAll();
  const text = term.selectionText() ?? '';
  term.clearSelection();
  return text.split('\n').map((l) => l.trimEnd());
}

describe('TermPane desktop context menu', () => {
  let link: StubLink;
  let host: HTMLDivElement;
  let p: TermPane;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0) as unknown as number);
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
    link = new StubLink();
    host = document.createElement('div');
    Object.defineProperty(host, 'clientWidth', { value: 800, configurable: true });
    Object.defineProperty(host, 'clientHeight', { value: 400, configurable: true });
    const canvas = document.createElement('canvas');
    const textarea = document.createElement('textarea');
    host.append(canvas, textarea);
    document.body.append(host);
    p = new TermPane(host, canvas, textarea, link.options(), appearanceOf(getPrefs()));
  });

  afterEach(() => {
    p.dispose();
    host.remove();
    useMenu.setState({ menu: undefined });
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('offers the actions on its selected text in its menu, placed at the pointer', async () => {
    const runs: Array<[string, SelectionContext]> = [];
    const off = registerSelectionAction({ id: 'test.translate', label: 'ai.menu.translate', run: (text, at) => runs.push([text, at]) });
    try {
      await vi.advanceTimersByTimeAsync(120);
      link.handler!.output(enc(NEW_SHELL + 'echo hello world'));
      await vi.advanceTimersByTimeAsync(120);
      const rightClick = () =>
        host.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 40, clientY: 8 }));
      const items = () => (useMenu.getState().menu?.entries ?? []).filter(isItem);
      rightClick();
      expect(items().map((i) => i.label)).not.toContain(t('ai.menu.translate'));
      (p as unknown as { term: Terminal }).term.selectAll();
      rightClick();
      items().find((i) => i.label === t('ai.menu.translate'))!.run!();
      expect(runs).toHaveLength(1);
      expect(runs[0]![0]).toContain('echo hello world');
      expect(runs[0]![1].surface).toBe('terminal');
      expect(runs[0]![1].anchor.rect()).toEqual({ left: 40, top: 8, right: 40, bottom: 8 });
    } finally {
      off();
    }
  });

  it('selects all and clears its view from its menu, sending nothing to the program', async () => {
    await vi.advanceTimersByTimeAsync(120);
    link.handler!.output(enc(NEW_SHELL + Array.from({ length: 40 }, (_, i) => `out ${i}\r\n`).join('') + '$ '));
    await vi.advanceTimersByTimeAsync(120);
    const rightClick = () =>
      host.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 40, clientY: 8 }));
    const item = (label: string) => (useMenu.getState().menu?.entries ?? []).filter(isItem).find((i) => i.label === label);
    rightClick();
    item(t('surface.selectAll'))!.run!();
    expect(p.selectionText()).toContain('out 0');
    p.clearSelection();
    expect(p.term!.hasSelection).toBe(false);
    if (navigator.platform.startsWith('Mac')) {
      const ta = host.querySelector('textarea')!;
      const cmdA = new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', metaKey: true, bubbles: true, cancelable: true });
      ta.dispatchEvent(cmdA);
      expect(cmdA.defaultPrevented).toBe(true);
      expect(p.selectionText()).toContain('out 0');
      expect(link.written).toEqual([]);
      p.clearSelection();
    }
    rightClick();
    item(t('surface.clear'))!.run!();
    await vi.advanceTimersByTimeAsync(20);
    expect(p.term!.scrollbar().total).toBe(p.term!.rows);
    expect(lines(p.term!).filter(Boolean)).toEqual(['$']);
    expect(p.term!.hasSelection).toBe(false);
    link.handler!.output(enc('\x1b[?1049h'));
    await vi.advanceTimersByTimeAsync(20);
    rightClick();
    expect(item(t('surface.clear'))).toBeUndefined();
    expect(link.written).toEqual([]);
  });
});
