// @vitest-environment jsdom
//
// The kit's inline forms (web/src/ui/InlineForm.tsx) and their checks
// (web/src/ui/validation.ts): a list's new row and a popover under its
// button; Enter submits, Escape cancels (a popover's through the overlay
// stack); fields are checked as they are typed, marked and described, and
// Submit says why it cannot act; a code the hub returns comes back to its
// field with its fix, one no field takes under the form; a popover with a
// form stays open when what its button is in scrolls.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, useRef, useState, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { InlineForm, InlineFormPopover, failureCode, fieldErrors, registerFieldErrors, validators, type InlineFormField } from '../ui';
import { resetOverlays } from '../ui/overlay';
import { t } from '../i18n';
import { tooltipText } from './tooltipText';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const removals: Array<() => void> = [];

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  resetOverlays();
  while (removals.length) removals.pop()!();
  vi.useRealTimers();
});

const render = (el: ReactElement) => act(() => root.render(el));
const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const field = (name: string) => $<HTMLInputElement>(`input[name="${name}"]`)!;
const submitButton = () => $<HTMLButtonElement>('button[type="submit"]')!;
function type(el: HTMLInputElement, text: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
function key(k: string, el: Element = document.activeElement ?? document.body, init: KeyboardEventInit = {}) {
  const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
  act(() => void el.dispatchEvent(e));
  return e;
}
/** Lets a submit's promise settle. */
const settle = () => act(async () => void (await Promise.resolve()));

const FORWARD: InlineFormField[] = [
  { name: 'port', label: 'Port', required: true, type: 'number', validate: validators.port() },
  { name: 'label', label: 'Label', grow: true },
];

describe('InlineForm', () => {
  it('submits with Enter once valid, and cancels with Escape (a row)', async () => {
    const submitted: Array<Record<string, string>> = [];
    const cancel = vi.fn();
    render(<InlineForm fields={FORWARD} submitLabel="Add" onSubmit={(v) => void submitted.push(v)} onCancel={cancel} />);
    // A row: its fields named by their placeholders.
    expect($('.ui-inline-form')!.getAttribute('data-layout')).toBe('row');
    expect(field('port').getAttribute('aria-label')).toBe('Port');
    // Nothing typed: Submit says what to fill in, and nothing is called wrong yet.
    expect(submitButton().getAttribute('aria-disabled')).toBe('true');
    expect(tooltipText(submitButton())).toContain(t('ui.form.fill', { field: 'Port' }));
    expect(field('port').hasAttribute('aria-invalid')).toBe(false);
    type(field('port'), '3000');
    type(field('label'), 'web');
    expect(submitButton().hasAttribute('aria-disabled')).toBe(false);
    act(() => field('label').focus());
    key('Enter');
    await settle();
    expect(submitted).toEqual([{ port: '3000', label: 'web' }]);
    const e = key('Escape', field('label'));
    expect(e.defaultPrevented).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('checks each field as it is typed: marked, described, and Submit says why', async () => {
    const onSubmit = vi.fn();
    render(<InlineForm fields={FORWARD} submitLabel="Add" onSubmit={onSubmit} onCancel={() => {}} />);
    type(field('port'), '70000');
    const port = field('port');
    expect(port.getAttribute('aria-invalid')).toBe('true');
    const message = document.getElementById(port.getAttribute('aria-describedby')!)!;
    expect(message.textContent).toBe(t('ui.valid.range', { min: 1, max: 65535 }));
    expect(tooltipText(submitButton())).toContain(t('ui.form.fix', { field: 'Port', message: message.textContent! }));
    // Enter while it is wrong: nothing is sent.
    act(() => port.focus());
    key('Enter');
    await settle();
    expect(onSubmit).not.toHaveBeenCalled();
    type(port, 'x');
    expect(document.getElementById(port.getAttribute('aria-describedby')!)!.textContent).toBe(t('ui.valid.number'));
    // Emptied once touched: required.
    type(port, '');
    expect(document.getElementById(port.getAttribute('aria-describedby')!)!.textContent).toBe(t('ui.valid.required'));
    type(port, '8080');
    expect(port.hasAttribute('aria-invalid')).toBe(false);
    expect(port.hasAttribute('aria-describedby')).toBe(false);
  });

  it('brings the hub’s code back to its field, with a fix that fills it in', async () => {
    // What the port forwards' feature would register: the port held by a
    // forward of its own, the next free one offered.
    removals.push(
      registerFieldErrors(
        'port_in_use',
        ({ values, params }) => ({
          field: 'port',
          message: `${values.port} is forwarded by ${String(params.holder)}`,
          fix: { label: `Use ${Number(values.port) + 1}`, values: { port: String(Number(values.port) + 1) } },
        }),
        'forwards',
      ),
    );
    const sent: string[] = [];
    const onSubmit = async (v: Record<string, string>) => {
      sent.push(v.port!);
      if (v.port === '3000') throw Object.assign(new Error('port_in_use'), { code: 'port_in_use', params: { holder: 'jupyter' } });
    };
    render(<InlineForm fields={FORWARD} submitLabel="Add" errorScope="forwards" onSubmit={onSubmit} onCancel={() => {}} />);
    type(field('port'), '3000');
    act(() => field('port').focus());
    key('Enter');
    await settle();
    await settle();
    const port = field('port');
    expect(port.getAttribute('aria-invalid')).toBe('true');
    const message = document.getElementById(port.getAttribute('aria-describedby')!)!;
    expect(message.textContent).toContain('3000 is forwarded by jupyter');
    // The same values cannot be sent again before the field changes.
    expect(submitButton().getAttribute('aria-disabled')).toBe('true');
    act(() => $<HTMLButtonElement>('[data-fix="port"]')!.click());
    expect(field('port').value).toBe('3001');
    expect(field('port').hasAttribute('aria-invalid')).toBe(false);
    act(() => field('port').focus());
    key('Enter');
    await settle();
    expect(sent).toEqual(['3000', '3001']);
  });

  it('shows a failure no field takes under the form, in the page’s words', async () => {
    const onSubmit = () => Promise.reject(Object.assign(new Error('boom'), { code: 'too_many' }));
    render(
      <InlineForm
        fields={FORWARD}
        submitLabel="Add"
        errorText={(e) => `Could not: ${(e as Error).message}`}
        onSubmit={onSubmit}
        onCancel={() => {}}
      />,
    );
    type(field('port'), '3000');
    act(() => submitButton().click());
    await settle();
    await settle();
    expect($('.ui-inline-form [role="alert"]')!.textContent).toBe('Could not: boom');
    // Typing again clears it.
    type(field('port'), '3002');
    expect($('.ui-inline-form [role="alert"]')).toBeNull();
  });

  it('maps codes by scope, else for every form, and reads codes off failures', () => {
    removals.push(registerFieldErrors('taken', () => ({ field: 'name', message: 'any' })));
    removals.push(registerFieldErrors('taken', () => ({ field: 'name', message: 'scoped' }), 'git'));
    expect(fieldErrors('taken', {}, {}, 'git')).toEqual([{ field: 'name', message: 'scoped' }]);
    expect(fieldErrors('taken', {}, {}, 'other')).toEqual([{ field: 'name', message: 'any' }]);
    expect(fieldErrors('unknown')).toEqual([]);
    expect(failureCode(Object.assign(new Error('x'), { code: 'taken', detail: 'by y' }))).toEqual({
      code: 'taken',
      params: { detail: 'by y' },
    });
    expect(failureCode(new Error('plain'))).toBeUndefined();
  });
});

describe('InlineFormPopover', () => {
  function Harness({ onSubmit, onCancel }: { onSubmit(v: Record<string, string>): void; onCancel(): void }) {
    const anchor = useRef<HTMLButtonElement>(null);
    const [open, setOpen] = useState(false);
    return (
      <div data-list="" style={{ overflow: 'auto' }}>
        <button type="button" ref={anchor} data-add="" onClick={() => setOpen(true)}>
          Add
        </button>
        <InlineFormPopover
          open={open}
          anchor={anchor}
          label="Forward a port"
          fields={FORWARD}
          submitLabel="Add"
          onSubmit={(v) => {
            onSubmit(v);
            setOpen(false);
          }}
          onCancel={() => {
            onCancel();
            setOpen(false);
          }}
        />
      </div>
    );
  }
  const pop = () => $('.ui-popover');

  it('opens under its button as a dialog with its first field focused, and submits with Enter', async () => {
    const onSubmit = vi.fn();
    render(<Harness onSubmit={onSubmit} onCancel={() => {}} />);
    act(() => $('[data-add]')!.click());
    expect(pop()!.getAttribute('role')).toBe('dialog');
    expect(pop()!.getAttribute('aria-label')).toBe('Forward a port');
    expect(document.activeElement).toBe(field('port'));
    // Labels above the fields.
    expect($<HTMLLabelElement>(`label[for="${field('port').id}"]`)!.textContent).toBe('Port');
    type(field('port'), '5173');
    key('Enter');
    await settle();
    expect(onSubmit).toHaveBeenCalledWith({ port: '5173', label: '' });
    expect(pop()).toBeNull();
  });

  it('cancels with Escape through the overlay stack, the keyboard back on its button', () => {
    const onCancel = vi.fn();
    render(<Harness onSubmit={() => {}} onCancel={onCancel} />);
    act(() => $('[data-add]')!.focus());
    act(() => $('[data-add]')!.click());
    type(field('port'), '12');
    key('Escape');
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(pop()).toBeNull();
    expect(document.activeElement).toBe($('[data-add]'));
  });

  it('stays open, what was typed kept, when what its button is in scrolls', () => {
    const onCancel = vi.fn();
    render(<Harness onSubmit={() => {}} onCancel={onCancel} />);
    act(() => $('[data-add]')!.click());
    type(field('port'), '4000');
    act(() => void $('[data-list]')!.dispatchEvent(new Event('scroll')));
    expect(pop()).not.toBeNull();
    expect(field('port').value).toBe('4000');
    expect(onCancel).not.toHaveBeenCalled();
  });
});
