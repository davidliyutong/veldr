// @vitest-environment jsdom

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true, retry: () => {} } }));

import { terminalWorkspace } from '../fakeTerms';
import { previewViews } from '../../core/layout';
import { actions } from '../../actions';
import { MediaView } from '../../components/MediaView';
import { t } from '../../i18n';
import type { MachineState } from '../../lib/machine';
import { pathMenu } from '../../actions/pathMenu';
import { isItem } from '@workspace/ui/contextMenu';
import {
  CodeEditorService,
  FAULT_THRESHOLD,
  FileExplorerService,
  FileOpenerService,
  PdfViewerService,
  isPluginSuspended,
  serviceRegistry,
} from '../../plugin-host/platform';
import { definePlugins } from '../../plugin-host/registry';
import { useStore } from '../../state/store';
import { withExpectedConsole } from '../consoleGuard';
import { createIsolatedPlatform, flushMicrotasks, stubPlugin, withoutService } from '../fixtures';

it('withdraws a partial service publication when activation fails asynchronously', async () => {
  const platform = createIsolatedPlatform();
  try {
    platform.host.register({
      id: PdfViewerService.pluginId,
      activationEvents: [`onService:${PdfViewerService.id}`],
      async activate(ctx) {
        ctx.services.provide(PdfViewerService, { PdfView: () => null });
        throw new Error('viewer init failed');
      },
    });
    const resolved = await withExpectedConsole(() => platform.services.resolve(PdfViewerService), ['warn']);
    expect(resolved).toBeUndefined();
    expect(platform.services.peek(PdfViewerService)).toBeUndefined();
  } finally {
    platform.dispose();
  }
});

describe('production consumer degradation: PdfViewerService + MediaView', () => {
  let hostEl: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    const pdfBytes = new TextEncoder().encode('%PDF-1.7\n%%EOF\n');
    vi.stubGlobal('fetch', async () => new Response(pdfBytes.slice(), { status: 200, headers: { ETag: '"pdf-1"' } }));
    const s = useStore.getState();
    s.setMachines([{ id: 'm', label: 'box', kind: 'local', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState]);
    hostEl = document.createElement('div');
    document.body.append(hostEl);
    root = createRoot(hostEl);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    hostEl.remove();
    vi.unstubAllGlobals();
  });

  it('shows loading fallback when PdfViewerService is absent, then renders once provided', async () => {
    expect(serviceRegistry.peek(PdfViewerService)).toBeUndefined();
    await act(async () => {
      root.render(createElement(MediaView, { m: 'm', path: '/docs/spec.pdf', shown: true }));
      await flushMicrotasks();
    });
    expect(hostEl.textContent).toContain(t('preview.loading'));
    expect(hostEl.querySelector('[role="alert"]')).toBeNull();

    // Once PdfViewerService becomes available, MediaView swaps seamlessly to PdfView.
    await act(async () => {
      serviceRegistry.provide(PdfViewerService, {
        PdfView: (p) => createElement('div', { className: 'pdf-live', 'data-title': p.title }, 'rendered-pdf'),
      });
      await flushMicrotasks();
    });
    expect(hostEl.querySelector('.pdf-live')?.getAttribute('data-title')).toBe('/docs/spec.pdf');
  });

  it('catches throwing PdfView inside MediaView PluginBoundary, suspends pdf plugin after repeated faults, and recovers on Resume', async () => {
    let broken = true;
    definePlugins([
      stubPlugin('pdf', {
        enableSetting: null,
        activationEvents: ['onService:pdf.viewer'],
        activate(ctx) {
          ctx.services.provide(PdfViewerService, {
            PdfView: (p) => {
              if (broken) throw new Error('pdfjs worker crash');
              return createElement('div', { className: 'pdf-recovered', 'data-title': p.title }, 'pdf-ok');
            },
          });
        },
      }),
    ]);

    await withExpectedConsole(async () => {
      await act(async () => {
        root.render(
          createElement(
            'div',
            null,
            createElement('div', { className: 'sibling-alive' }, 'host-ok'),
            createElement(MediaView, { m: 'm', path: '/docs/broken.pdf', shown: true }),
          ),
        );
        await flushMicrotasks();
      });
    });

    // Sibling UI unaffected; MediaView renders PluginBoundary alert with Retry.
    expect(hostEl.querySelector('.sibling-alive')?.textContent).toBe('host-ok');
    expect(hostEl.querySelector('[role="alert"]')?.textContent).toContain('pdfjs worker crash');

    for (let attempt = 1; attempt < FAULT_THRESHOLD; attempt++) {
      const btn = hostEl.querySelector<HTMLButtonElement>('.plugin-error button')!;
      await withExpectedConsole(async () => {
        await act(async () => {
          btn.click();
          await flushMicrotasks();
        });
      });
    }

    expect(isPluginSuspended('pdf')).toBe(true);
    expect(serviceRegistry.peek(PdfViewerService)).toBeUndefined();
    expect(hostEl.querySelector('[data-plugin-suspended="pdf"]')).not.toBeNull();

    // Recover after fixing provider and pressing Resume.
    broken = false;
    const resumeBtn = hostEl.querySelector<HTMLButtonElement>('.plugin-error button')!;
    await act(async () => {
      resumeBtn.click();
      await flushMicrotasks();
    });
    expect(isPluginSuspended('pdf')).toBe(false);
    expect(hostEl.querySelector('.pdf-recovered')?.getAttribute('data-title')).toBe('/docs/broken.pdf');
  });
});

describe('file operations without an editor or explorer', () => {
  it('pathMenu falls back cleanly to Copy Path when FileExplorerService is absent', () => {
    withoutService(FileExplorerService);
    const entries = pathMenu('m', '/home/u/a.ts', false);
    expect(entries.filter(isItem).map((e) => e.label)).toEqual([t('menu.copyPath')]);
  });

  it('actions.openPath falls back to openPreview when FileOpenerService and CodeEditorService are absent', async () => {
    withoutService(FileOpenerService);
    withoutService(CodeEditorService);
    definePlugins([]);
    const hub = await terminalWorkspace('m', 't1', 'w1', '/home/u');
    await actions.openPath('m', '/home/u/readme.md', { line: 4, from: 't1' });
    expect(previewViews(hub.model.layout('m')!.workspaces[0]).map(({ view }) => view.path)).toEqual(['/home/u/readme.md']);
  });
});
