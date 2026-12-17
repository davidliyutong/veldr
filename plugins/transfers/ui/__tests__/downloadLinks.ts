// Captures browser download link clicks and hub download.watch messages for
// transfers plugin tests, cleaning up active downloads after each test.

import { afterEach, beforeEach, expect, vi } from 'vitest';
import { conn } from '@host/connection';
import * as downloads from '../download';

export function withDownloadLinks() {
  const clicked: string[] = [];
  const sent: unknown[] = [];
  beforeEach(() => {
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
