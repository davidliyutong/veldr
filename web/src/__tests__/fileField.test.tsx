// @vitest-environment jsdom
//
// A file chosen from this computer (ui/FileField.tsx): a button that opens
// the system's chooser, the name chosen beside it, the browser's own field
// hidden; the same file chosen again is a change too; a field that cannot
// take a file now says why and opens nothing.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { t } from '../i18n';
import { FileField } from '../ui';
import { tooltipText } from './tooltipText';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('FileField', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  const input = () => host.querySelector<HTMLInputElement>('input[type="file"]')!;
  const button = () => host.querySelector<HTMLButtonElement>('[data-file-choose]')!;
  const choose = (file: File) =>
    act(() => {
      Object.defineProperty(input(), 'files', { value: [file], configurable: true });
      input().dispatchEvent(new Event('change', { bubbles: true }));
    });

  it('opens the chooser from its button and shows the name chosen, the browser’s field hidden', () => {
    const onChange = vi.fn();
    act(() => root.render(createElement(FileField, { label: 'Export file', accept: '.json', onChange, 'data-field': 'file' })));
    const group = host.querySelector<HTMLElement>('[data-field="file"]')!;
    expect(group.getAttribute('role')).toBe('group');
    expect(group.getAttribute('aria-label')).toBe('Export file');
    expect(input().hidden).toBe(true);
    expect(input().accept).toBe('.json');
    expect(button().textContent).toBe(t('ui.file.choose'));
    // No file yet: it says so, described by it.
    const name = document.getElementById(button().getAttribute('aria-describedby')!)!;
    expect(name.textContent).toBe(t('ui.file.none'));
    const opened = vi.spyOn(input(), 'click').mockImplementation(() => {});
    act(() => button().click());
    expect(opened).toHaveBeenCalledTimes(1);
    const file = new File(['{}'], 'vault.json');
    choose(file);
    expect(onChange).toHaveBeenCalledWith(file);
    // Reset after each choice: the same file again is a change too.
    expect(input().value).toBe('');
    act(() => root.render(createElement(FileField, { label: 'Export file', value: file, onChange })));
    expect(name.isConnected ? name.textContent : host.querySelector('.ui-file-name')!.textContent).toBe('vault.json');
    choose(file);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('says why it cannot take a file now, and opens nothing', () => {
    act(() => root.render(createElement(FileField, { label: 'File', onChange: () => {}, disabledReason: 'viewOnly' })));
    expect(button().getAttribute('aria-disabled')).toBe('true');
    expect(tooltipText(button())).toContain(t('ui.disabled.viewOnly'));
    const opened = vi.spyOn(input(), 'click').mockImplementation(() => {});
    act(() => button().click());
    expect(opened).not.toHaveBeenCalled();
  });
});
