// What an activity entry says a call was about (subjectOf): the browser
// view of the browser tools, which a browser pane reads to say that an
// agent drives its page (docs/features/48-agent-browser-cdp.md).
import { describe, expect, test } from 'bun:test';
import { subjectOf } from '../../service/activity.ts';

describe('subjectOf', () => {
  test('names the browser view a browser tool acted on, from its arguments or, for open_browser, its result', () => {
    expect(subjectOf('browser_act', { viewId: 'm1|bview_1', action: 'click' }, { status: 'ok' })).toEqual({ view: 'm1|bview_1' });
    expect(subjectOf('read_browser', { viewId: 'm1|bview_1' }, {})).toEqual({ view: 'm1|bview_1' });
    expect(subjectOf('browser_takeover_status', { viewId: 'm1|bview_1' }, {})).toEqual({ view: 'm1|bview_1' });
    expect(subjectOf('open_browser', { url: 'https://example.com/' }, { ok: true, viewId: 'm1|bview_2' })).toEqual({ view: 'm1|bview_2' });
  });

  test('names no view for other tools, nor one that is not a string', () => {
    expect(subjectOf('read_terminal', { terminalId: 't1', viewId: 'm1|bview_1' }, {})).toEqual({ terminal: 't1' });
    expect(subjectOf('browser_act', { viewId: 42 }, {})).toEqual({});
    expect(subjectOf('open_browser', { url: 'https://example.com/' }, undefined)).toEqual({});
  });
});
