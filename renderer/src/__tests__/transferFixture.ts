// Exercise the real transfer queues without mounting the status bar. Defer
// app imports until each suite has installed its desktop and transport fakes.
import { afterEach, beforeEach, expect, vi } from 'vitest';
import { TransfersService } from '../plugin-host/platform/contracts';
import { serviceRegistry } from '../plugin-host/platform/services';

export function withTransfers() {
  beforeEach(async () => {
    const { transferActions } = await import('../../../plugins/transfers/ui/actions');
    const lifetime = new AbortController();
    serviceRegistry.provide(TransfersService, transferActions(lifetime.signal));
    return () => lifetime.abort();
  });
}

/** Capture the link and its progress subscription, including in consumers
 * that know the transfer service only through its public contract. */
export function withDownloadLinks() {
  const clicked: string[] = [];
  const sent: unknown[] = [];
  let downloads: typeof import('../../../plugins/transfers/ui/download');
  beforeEach(async () => {
    downloads = await import('../../../plugins/transfers/ui/download');
    const { conn } = await import('../lib/conn');
    clicked.length = sent.length = 0;
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this.getAttribute('href') ?? '');
    });
    const send = vi.spyOn(conn, 'send').mockImplementation((msg) => sent.push(msg));
    return () => {
      click.mockRestore();
      send.mockRestore();
    };
  });
  afterEach(() => {
    // Settle live entries before the host clears storage so timers cannot escape the test.
    for (const { id } of downloads.useDownloads.getState().active) downloads.downloadEvent({ id, state: 'cancelled' });
    downloads.useDownloads.setState({ history: [], panel: false });
    downloads.useSavedDownloads.setState({}, true);
  });
  function expectFollowed(m: string, ...paths: string[]) {
    const active = downloads.useDownloads.getState().active;
    expect(active).toMatchObject([{ m, paths }]);
    const { id } = active[0];
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    const params = new URLSearchParams(paths.map((p) => ['path', p]));
    expect(clicked).toEqual([`/api/m/${m}/download?${params}&dl=${id}`]);
    expect(sent).toContainEqual({ t: 'download.watch', ids: [id] });
  }
  return { clicked, sent, expectFollowed };
}
