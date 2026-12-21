// @vitest-environment jsdom
//
// GUI window clipboard gating (packages/terminal/src/vt/clipboard.ts policy) and Chinese IME
// composition isolation (imeKey() + dynamic KeySym vs paste-fallback toggle).

import { sliceUtf8Head } from '@workspace/client-core/bytes';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../../../renderer/src/app/desktopHosts';
import { storage } from '@workspace/client-core/brand';
import { GuiClipboardBridge, isRemotePasteShortcut, MAX_GUI_IME_TEXT_BYTES, type GuiCaps } from '../clipboard';
import { GuiImeController, loadGuiImeMode, saveGuiImeMode } from '../ime';
import { usePrefs } from '@host/preferences';
import { useStore } from '../../../../renderer/src/state/store';
import { forgetProgramClipboard } from '@workspace/terminal/vt/clipboard';

const setProgramClipboard = (programClipboard: 'auto' | 'ask' | 'off') =>
  usePrefs.setState((s) => ({ prefs: { ...s.prefs, programClipboard } }));

describe('GUI clipboard bridge (vt/clipboard.ts gating + fallback)', () => {
  const writeText = vi.fn(() => Promise.resolve());
  const readText = vi.fn(() => Promise.resolve('from browser'));

  beforeEach(() => {
    forgetProgramClipboard();
    useStore.setState({ toasts: [] });
    writeText.mockClear();
    readText.mockClear();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText, readText },
    });
    setProgramClipboard('auto');
  });

  afterEach(() => {
    forgetProgramClipboard();
    setProgramClipboard('auto');
  });

  it('trims UTF-8 strings on code-point boundaries and recognizes remote paste shortcuts', () => {
    // Each Chinese character is 3 UTF-8 bytes; 7 bytes fits 2 characters ("你好"), never a split surrogate.
    expect(sliceUtf8Head('你好世界', 7)).toBe('你好');
    expect(sliceUtf8Head('🚀a', 3)).toBe('');
    expect(sliceUtf8Head('🚀a', 4)).toBe('🚀');
    expect(isRemotePasteShortcut({ ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, code: 'KeyV' })).toBe(true);
    expect(isRemotePasteShortcut({ ctrlKey: false, shiftKey: true, altKey: false, metaKey: false, code: 'Insert' })).toBe(true);
    expect(isRemotePasteShortcut({ ctrlKey: false, shiftKey: false, altKey: false, metaKey: true, code: 'KeyV' })).toBe(false);
    expect(isRemotePasteShortcut({ ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, code: 'KeyV' })).toBe(false);
  });

  it('gates remote X11 clipboard updates through terminal.programClipboard (auto / ask / off)', () => {
    const sent: Array<Record<string, unknown>> = [];
    let control = true;
    const caps: GuiCaps = { clipboard: true, unicode: true };
    const bridge = new GuiClipboardBridge({
      machine: 'gpu',
      canControl: () => control,
      caps: () => caps,
      send: (c) => sent.push(c),
    });

    // auto + recent user input -> writes local clipboard automatically.
    setProgramClipboard('auto');
    bridge.recordInput();
    expect(bridge.onRemoteClipboard('remote selection')).toBe(true);
    expect(writeText).toHaveBeenCalledWith('remote selection');

    // ask -> does NOT auto-write local clipboard, emits confirmation toast instead.
    writeText.mockClear();
    useStore.setState({ toasts: [] });
    setProgramClipboard('ask');
    bridge.recordInput();
    expect(bridge.onRemoteClipboard('ask selection')).toBe(true);
    expect(writeText).not.toHaveBeenCalled();
    expect(useStore.getState().toasts.length).toBeGreaterThan(0);

    // off -> silently refused, no clipboard write and no toast.
    useStore.setState({ toasts: [] });
    setProgramClipboard('off');
    bridge.recordInput();
    expect(bridge.onRemoteClipboard('blocked')).toBe(false);
    expect(writeText).not.toHaveBeenCalled();
    expect(useStore.getState().toasts).toHaveLength(0);

    // View-only blocks all remote clipboard updates even under auto.
    setProgramClipboard('auto');
    control = false;
    expect(bridge.onRemoteClipboard('view only')).toBe(false);
    expect(writeText).not.toHaveBeenCalled();
  });

  it('pastes via atomic remote paste when supported and falls back to keysym on legacy helpers or when clipboard is off', async () => {
    const sent: Array<Record<string, unknown>> = [];
    let caps: GuiCaps = { clipboard: true, unicode: true };
    const bridge = new GuiClipboardBridge({
      machine: 'gpu',
      canControl: () => true,
      caps: () => caps,
      send: (c) => sent.push(c),
    });

    // Helper with clipboard -> sends atomic text(mode: 'paste').
    expect(bridge.pasteText('你好', 'paste')).toBe(true);
    expect(sent.splice(0)).toEqual([{ cmd: 'text', text: '你好', mode: 'paste' }]);

    // Large paste (> MAX_GUI_IME_TEXT_BYTES) splits into clipboard + Ctrl+V keys.
    const big = 'a'.repeat(MAX_GUI_IME_TEXT_BYTES + 100);
    expect(bridge.pasteText(big, 'paste')).toBe(true);
    expect(sent[0]).toEqual({ cmd: 'clipboard', text: big });
    expect(sent.slice(1).map((c) => c.cmd)).toEqual(['key', 'key', 'key', 'key']);
    sent.length = 0;

    // Legacy helper without clipboard -> falls back to keysym mode.
    caps = { clipboard: false, unicode: false };
    expect(bridge.pasteText('fallback', 'paste')).toBe(true);
    expect(sent.splice(0)).toEqual([{ cmd: 'text', text: 'fallback', mode: 'keysym' }]);

    // Clipboard policy off -> also falls back to keysym and blocks syncLocalToRemote.
    caps = { clipboard: true, unicode: true };
    setProgramClipboard('off');
    expect(bridge.pasteText('no-clip', 'paste')).toBe(true);
    expect(sent.splice(0)).toEqual([{ cmd: 'text', text: 'no-clip', mode: 'keysym' }]);
    expect(await bridge.syncLocalToRemote()).toBe(false);
    expect(sent).toHaveLength(0);

    // Sync the current text for each gesture. The X selection owner can change between pastes.
    setProgramClipboard('auto');
    expect(await bridge.syncLocalToRemote()).toBe(true);
    expect(sent.splice(0)).toEqual([{ cmd: 'clipboard', text: 'from browser' }]);
    expect(await bridge.syncLocalToRemote()).toBe(true);
    expect(sent.splice(0)).toEqual([{ cmd: 'clipboard', text: 'from browser' }]);
  });

  it('serves recent remote copy on copy event and requests X11 selection when none is cached', () => {
    const sent: Array<Record<string, unknown>> = [];
    const bridge = new GuiClipboardBridge({
      machine: 'gpu',
      canControl: () => true,
      caps: () => ({ clipboard: true, unicode: true }),
      send: (c) => sent.push(c),
    });

    // Empty cache -> requests current remote X11 selection.
    const setData = vi.fn();
    const preventDefault = vi.fn();
    const copyEv = { clipboardData: { setData }, preventDefault } as unknown as ClipboardEvent;
    expect(bridge.handleCopyEvent(copyEv)).toBe(false);
    expect(sent.splice(0)).toEqual([{ cmd: 'clipboard_request' }]);

    // After a remote copy arrives within the auto gate, browser copy event writes it to clipboardData.
    setProgramClipboard('auto');
    bridge.recordInput();
    bridge.onRemoteClipboard('cached remote text');
    expect(bridge.handleCopyEvent(copyEv)).toBe(true);
    expect(setData).toHaveBeenCalledWith('text/plain', 'cached remote text');
    expect(preventDefault).toHaveBeenCalled();
  });

  it('only puts IME commits on the remote clipboard when clipboard sync is enabled', () => {
    const send = vi.fn();
    const caps: GuiCaps = { clipboard: true, unicode: true };
    const bridge = new GuiClipboardBridge({ machine: 'gpu', canControl: () => true, caps: () => caps, send });

    bridge.commitIme('你好', 'keysym');
    expect(send).toHaveBeenLastCalledWith({ cmd: 'text', text: '你好', mode: 'keysym' });
    bridge.commitIme('你好', 'paste');
    expect(send).toHaveBeenLastCalledWith({ cmd: 'text', text: '你好', mode: 'paste' });
    caps.unicode = false;
    bridge.commitIme('你好', 'keysym');
    expect(send).toHaveBeenLastCalledWith({ cmd: 'text', text: '你好', mode: 'paste' });
    setProgramClipboard('off');
    bridge.commitIme('你好', 'paste');
    expect(send).toHaveBeenLastCalledWith({ cmd: 'text', text: '你好', mode: 'keysym' });
  });
});

describe('GUI Chinese IME controller (imeKey isolation + mode toggle)', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    storage.remove('gui.imeMode');
  });

  afterEach(() => {
    host.remove();
    storage.remove('gui.imeMode');
  });

  it('isolates IME composition keys via imeKey() and suppresses matching orphan keyups', () => {
    const commits: Array<{ text: string; mode: string }> = [];
    const ime = new GuiImeController({
      host,
      canControl: () => true,
      onCommit: (text, mode) => commits.push({ text, mode }),
    });

    // Normal physical key passes through.
    expect(ime.shouldIgnoreKeyDown({ isComposing: false, keyCode: 65, code: 'KeyA' })).toBe(false);
    expect(ime.shouldIgnoreKeyUp({ isComposing: false, keyCode: 65, code: 'KeyA' })).toBe(false);

    // Keydown with isComposing or keyCode 229 is blocked, and its post-composition keyup is also blocked.
    expect(ime.shouldIgnoreKeyDown({ isComposing: true, keyCode: 229, code: 'KeyN' })).toBe(true);
    expect(ime.shouldIgnoreKeyUp({ isComposing: false, keyCode: 78, code: 'KeyN' })).toBe(true);
    // Subsequent normal keyup of the same physical code passes through once consumed.
    expect(ime.shouldIgnoreKeyUp({ isComposing: false, keyCode: 78, code: 'KeyN' })).toBe(false);

    // Composition session commits Chinese text ONCE even if a trailing input event fires.
    ime.input.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
    expect(ime.isComposing()).toBe(true);
    expect(ime.shouldIgnoreKeyDown({ isComposing: false, keyCode: 13, code: 'Enter' })).toBe(true);
    ime.input.value = '你好世界';
    ime.input.dispatchEvent(new CompositionEvent('compositionend', { data: '你好世界' }));
    ime.input.dispatchEvent(new InputEvent('input', { data: '你好世界', inputType: 'insertCompositionText' }));
    expect(commits).toEqual([{ text: '你好世界', mode: 'keysym' }]);
    expect(ime.isComposing()).toBe(false);
    // Matching keyup of the Enter that committed composition is suppressed.
    expect(ime.shouldIgnoreKeyUp({ isComposing: false, keyCode: 13, code: 'Enter' })).toBe(true);

    ime.input.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
    ime.input.value = 'uncommitted';
    ime.input.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
    expect(commits).toHaveLength(1);

    // Paste input events are skipped (handled by GuiClipboardBridge).
    ime.input.value = 'pasted';
    ime.input.dispatchEvent(new InputEvent('input', { data: 'pasted', inputType: 'insertFromPaste' }));
    expect(commits).toHaveLength(1);

    ime.dispose();
  });

  it('persists keysym / paste fallback toggle and blocks commits in view-only mode', () => {
    expect(loadGuiImeMode()).toBe('keysym');
    saveGuiImeMode('paste');
    expect(loadGuiImeMode()).toBe('paste');

    let control = true;
    const commits: Array<{ text: string; mode: string }> = [];
    const ime = new GuiImeController({
      host,
      canControl: () => control,
      onCommit: (text, mode) => commits.push({ text, mode }),
    });
    expect(ime.getMode()).toBe('paste');

    ime.input.dispatchEvent(new CompositionEvent('compositionend', { data: '粘贴模式' }));
    expect(commits).toEqual([{ text: '粘贴模式', mode: 'paste' }]);

    ime.setMode('keysym');
    expect(loadGuiImeMode()).toBe('keysym');
    ime.input.dispatchEvent(new CompositionEvent('compositionend', { data: '键位池模式' }));
    expect(commits[1]).toEqual({ text: '键位池模式', mode: 'keysym' });

    // View-only blocks commits.
    control = false;
    ime.input.dispatchEvent(new CompositionEvent('compositionend', { data: 'blocked' }));
    expect(commits).toHaveLength(2);

    // Only an echo of the commit is suppressed, not a different next character.
    control = true;
    ime.input.dispatchEvent(new CompositionEvent('compositionend', { data: '字' }));
    ime.input.dispatchEvent(new InputEvent('input', { data: '!', inputType: 'insertText' }));
    expect(commits.slice(2).map((c) => c.text)).toEqual(['字', '!']);
    ime.dispose();
  });
});
