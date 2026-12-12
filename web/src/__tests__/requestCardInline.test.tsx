// @vitest-environment jsdom
//
// The kit's request card asked in the flow of a record (ui/RequestCard.tsx
// `inline`: a chat's transcript): a group that is no stop of Tab and plays
// no entrance, its answers in the one order (refusal first, grant last)
// with their keys, and once answered how it was, in place of the answers.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ShieldQuestion } from 'lucide-react';
import { RequestCard } from '../ui';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const card = () => host.querySelector<HTMLElement>('.ui-request')!;
const buttons = () => [...host.querySelectorAll<HTMLButtonElement>('.ui-request-buttons button')];

describe('a request card in a record', () => {
  it('is a group out of the Tab order, its answers refusal first and grant last, each with its key', async () => {
    const pressed: string[] = [];
    await act(async () =>
      root.render(
        createElement(
          RequestCard,
          {
            inline: true,
            role: 'group',
            icon: ShieldQuestion,
            title: 'Run a command?',
            deny: { label: 'Reject', keys: '3', onPress: () => pressed.push('reject'), 'data-option': 'reject_once' },
            more: [{ label: 'Allow for this session', keys: '2', onPress: () => pressed.push('session') }],
            allow: { label: 'Allow once', keys: '1', onPress: () => pressed.push('once') },
          },
          'ls -la',
        ),
      ),
    );
    expect(card().getAttribute('role')).toBe('group');
    expect(card().tabIndex).toBe(-1);
    expect(card().hasAttribute('data-inline')).toBe(true);
    expect(buttons().map((b) => b.textContent)).toEqual(['Reject', 'Allow for this session', 'Allow once']);
    expect(buttons().map((b) => b.getAttribute('aria-keyshortcuts'))).toEqual(['3', '2', '1']);
    expect(buttons()[0].dataset.option).toBe('reject_once');
    // A long label is cut to its button (and whole in its hint).
    expect(buttons()[1].querySelector('.ui-truncate')).not.toBeNull();
    await act(async () => buttons()[2].click());
    expect(pressed).toEqual(['once']);
  });

  it('once answered says how in place of its answers, and is drawn settled', async () => {
    const onPress = vi.fn();
    await act(async () =>
      root.render(
        createElement(RequestCard, {
          inline: true,
          role: 'group',
          title: 'Run a command?',
          allow: { label: 'Allow once', onPress },
          outcome: 'You chose Allow once.',
        }),
      ),
    );
    expect(buttons()).toHaveLength(0);
    expect(host.querySelector('.ui-request-outcome')?.textContent).toBe('You chose Allow once.');
    expect(host.querySelector('.ui-request-outcome')?.getAttribute('role')).toBe('status');
    expect(card().hasAttribute('data-settled')).toBe(true);
  });

  it('in the notification area keeps its Tab stop and its alertdialog role', async () => {
    await act(async () => root.render(createElement(RequestCard, { title: 'Approve?', allow: { label: 'Approve', onPress: () => {} } })));
    expect(card().getAttribute('role')).toBe('alertdialog');
    expect(card().tabIndex).toBe(0);
    expect(card().hasAttribute('data-inline')).toBe(false);
  });
});
