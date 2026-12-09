// @vitest-environment jsdom
//
// Push-to-talk follows the keys of ai.pushToTalk: a modifier held alone
// listens while held, tapped twice listens until it is tapped again, any
// other key listens while held longer than KEY_HOLD_MS or, pressed briefly,
// until it is pressed again; its presses reach nothing else. The HUD says
// how to pause, and the AI page's dictation section binds the keys as the
// keyboard shortcuts page does. While a shortcut is recorded it leaves the
// keys to the recorder. Its command runs on a chord from a terminal, an
// editor or a composer alike, and on a key a browser pane forwards,
// whenever dictation is available.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {} } }));

import { useKeys, type Binding } from '../keybindings';
import { bindingLabel, commandEnabled, handleForwardedShortcut, handleKey, installPageKeys, shellKeyContext } from '../keymap';
import { GESTURE_DOUBLE_MS, GESTURE_HOLD_MS, GESTURE_TAP_MS, keyLabel } from '../keys';
import { useSettings } from '../settings';
import { useStore } from '../state/store';
import { aiPlugin } from '../plugins/ai';
import { useDictation } from '../plugins/ai/dictation';
import { pushToTalkHint } from '../plugins/ai/DictationHud';
import { installPushToTalk, KEY_HOLD_MS, PUSH_TO_TALK, usePushToTalk } from '../plugins/ai/pushToTalk';
import { PushToTalkSetting } from '../plugins/ai/PushToTalkSetting';
import { collectBrowserShortcuts } from '../plugins/browser/BrowserLayer';
import { Palette } from '../components/Palette';
import { definePlugins } from '../plugins/registry';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bound = (...keys: string[]): Binding[] => keys.map((key) => ({ key, command: PUSH_TO_TALK, when: 'always' }));

/** A detector over bindings, with a dictation that listens between start and stop. */
function detector(bindings: Binding[]) {
  const st = { listening: false, starts: 0, stops: 0, cancels: 0 };
  const off = installPushToTalk({
    bindings: () => bindings,
    isEnabled: () => true,
    isListening: () => st.listening,
    onStart: () => {
      st.starts++;
      st.listening = true;
    },
    onStop: () => {
      st.stops++;
      st.listening = false;
    },
    onCancel: () => {
      st.cancels++;
      st.listening = false;
    },
  });
  return { st, off };
}

const fire = (type: 'keydown' | 'keyup', init: KeyboardEventInit, target: EventTarget = window) => {
  const ev = new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(ev);
  return ev;
};
const altDown = () => fire('keydown', { key: 'Alt', code: 'AltLeft', altKey: true });
const altUp = () => fire('keyup', { key: 'Alt', code: 'AltLeft' });
const tapAlt = () => {
  altDown();
  vi.advanceTimersByTime(60);
  altUp();
};

let off: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  off?.();
  off = undefined;
  vi.useRealTimers();
});

describe('push-to-talk keys', () => {
  it('listens on a double tap of Option until it is tapped once more; a single tap, a slow tap or a chord between does nothing', () => {
    const d = detector(bound('alt alt'));
    off = d.off;
    // Held longer than a tap, then tapped: no double tap.
    altDown();
    vi.advanceTimersByTime(GESTURE_TAP_MS + 50);
    altUp();
    tapAlt();
    expect(d.st.starts).toBe(0);
    // Too far apart.
    vi.advanceTimersByTime(GESTURE_DOUBLE_MS + 100);
    tapAlt();
    expect(d.st.starts).toBe(0);
    // A key between the taps.
    vi.advanceTimersByTime(GESTURE_DOUBLE_MS + 100);
    tapAlt();
    fire('keydown', { key: 'f', code: 'KeyF', altKey: true });
    tapAlt();
    expect(d.st.starts).toBe(0);
    vi.advanceTimersByTime(GESTURE_DOUBLE_MS + 100);
    // Twice: it listens, and stays listening.
    tapAlt();
    vi.advanceTimersByTime(100);
    tapAlt();
    expect(d.st.starts).toBe(1);
    expect(usePushToTalk.getState()).toEqual({ mode: 'latched', key: 'alt alt' });
    vi.advanceTimersByTime(5000);
    expect(d.st.stops).toBe(0);
    // Once more: it pauses, and that tap starts no double tap.
    tapAlt();
    expect(d.st.stops).toBe(1);
    vi.advanceTimersByTime(100);
    tapAlt();
    expect(d.st.starts).toBe(1);
    expect(usePushToTalk.getState().mode).toBeUndefined();
  });

  it('a double tap pauses listening started otherwise, and starts again after a pause elsewhere', () => {
    const d = detector(bound('alt alt'));
    off = d.off;
    d.st.listening = true;
    tapAlt();
    vi.advanceTimersByTime(100);
    tapAlt();
    expect(d.st.stops).toBe(1);
    vi.advanceTimersByTime(1000);
    tapAlt();
    vi.advanceTimersByTime(100);
    tapAlt();
    expect(d.st.starts).toBe(1);
    // Paused from the HUD: the next double tap starts at once.
    d.st.listening = false;
    vi.advanceTimersByTime(1000);
    tapAlt();
    vi.advanceTimersByTime(100);
    tapAlt();
    expect(d.st.starts).toBe(2);
  });

  it('listens while a key is held, until it is pressed again after a short press; its presses reach nothing else', () => {
    const d = detector(bound('ctrl+shift+space'));
    off = d.off;
    const inner = vi.fn();
    window.addEventListener('keydown', inner);
    const press = (init: KeyboardEventInit = {}) => fire('keydown', { key: ' ', code: 'Space', ctrlKey: true, shiftKey: true, ...init });
    const release = () => fire('keyup', { key: ' ', code: 'Space', ctrlKey: true, shiftKey: true });
    try {
      // Held: listens until let go.
      const ev = press();
      expect(ev.defaultPrevented).toBe(true);
      expect(d.st.starts).toBe(1);
      expect(usePushToTalk.getState()).toEqual({ mode: 'held', key: 'ctrl+shift+space' });
      vi.advanceTimersByTime(KEY_HOLD_MS + 100);
      expect(press({ repeat: true }).defaultPrevented).toBe(true);
      expect(d.st.starts).toBe(1);
      release();
      expect(d.st.stops).toBe(1);
      // Pressed briefly: listens until pressed again.
      press();
      vi.advanceTimersByTime(80);
      release();
      expect(d.st.starts).toBe(2);
      expect(d.st.stops).toBe(1);
      expect(usePushToTalk.getState()).toEqual({ mode: 'latched', key: 'ctrl+shift+space' });
      press();
      expect(d.st.stops).toBe(2);
      vi.advanceTimersByTime(KEY_HOLD_MS + 100);
      release();
      expect(d.st.starts).toBe(2);
      expect(inner).not.toHaveBeenCalled();
      // Other keys go on as before.
      fire('keydown', { key: 'a', code: 'KeyA', ctrlKey: true });
      expect(inner).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('keydown', inner);
    }
  });

  it('lets a key go when its modifier is (macOS sends no key up while Cmd is down), and Esc ends while held', () => {
    const d = detector(bound('cmd+shift+d'));
    off = d.off;
    fire('keydown', { key: 'd', code: 'KeyD', metaKey: true, shiftKey: true });
    vi.advanceTimersByTime(KEY_HOLD_MS + 100);
    fire('keyup', { key: 'Meta', code: 'MetaLeft', shiftKey: true });
    expect(d.st.stops).toBe(1);
    // Its own key up afterwards is taken too.
    expect(fire('keyup', { key: 'd', code: 'KeyD', shiftKey: true }).defaultPrevented).toBe(true);
    fire('keydown', { key: 'd', code: 'KeyD', metaKey: true, shiftKey: true });
    expect(d.st.starts).toBe(2);
    fire('keydown', { key: 'Escape', code: 'Escape', metaKey: true, shiftKey: true });
    expect(d.st.cancels).toBe(1);
    expect(usePushToTalk.getState().mode).toBeUndefined();
  });

  it('follows the keys bound: another modifier held, nothing for a modifier not bound, nothing in a password field', () => {
    const d = detector(bound('ctrl'));
    off = d.off;
    altDown();
    vi.advanceTimersByTime(GESTURE_HOLD_MS + 50);
    altUp();
    expect(d.st.starts).toBe(0);
    fire('keydown', { key: 'Control', code: 'ControlLeft', ctrlKey: true });
    vi.advanceTimersByTime(GESTURE_HOLD_MS + 10);
    expect(d.st.starts).toBe(1);
    expect(usePushToTalk.getState()).toEqual({ mode: 'held', key: 'ctrl' });
    fire('keyup', { key: 'Control', code: 'ControlLeft' });
    expect(d.st.stops).toBe(1);
    const pw = document.createElement('input');
    pw.type = 'password';
    document.body.append(pw);
    try {
      pw.focus();
      fire('keydown', { key: 'Control', code: 'ControlLeft', ctrlKey: true }, pw);
      vi.advanceTimersByTime(GESTURE_HOLD_MS + 10);
      fire('keyup', { key: 'Control', code: 'ControlLeft' }, pw);
      expect(d.st.starts).toBe(1);
    } finally {
      pw.remove();
    }
  });

  it('follows the page’s bindings, none when unbound', () => {
    const saved = useKeys.getState().effective;
    const st = { starts: 0 };
    off = installPushToTalk({ isEnabled: () => true, onStart: () => st.starts++, onStop: () => {}, onCancel: () => {} });
    try {
      useKeys.setState({ effective: [] });
      altDown();
      vi.advanceTimersByTime(GESTURE_HOLD_MS + 10);
      altUp();
      expect(st.starts).toBe(0);
      useKeys.setState({ effective: bound('alt') });
      altDown();
      vi.advanceTimersByTime(GESTURE_HOLD_MS + 10);
      altUp();
      expect(st.starts).toBe(1);
    } finally {
      useKeys.setState({ effective: saved });
    }
  });

  it('forwards its keys from browser panes, not its gestures (no stroke of a view is a modifier alone)', () => {
    expect(collectBrowserShortcuts(bound('alt', 'alt alt', 'cmd+shift+space'))).toEqual(['cmd+shift+space']);
  });

  it('says how to pause', () => {
    expect(pushToTalkHint(undefined, 'alt')).toBeUndefined();
    expect(pushToTalkHint('held', 'alt')).toBe(`Release ${keyLabel('alt')} to pause`);
    expect(pushToTalkHint('latched', 'alt alt')).toBe(`Tap ${keyLabel('alt')} to pause`);
    expect(pushToTalkHint('latched', 'cmd+shift+space')).toBe(`Press ${keyLabel('cmd+shift+space')} again to pause`);
  });
});

describe('push-to-talk in the AI settings', () => {
  let host: HTMLDivElement;
  let root: Root;
  const saved = useKeys.getState();

  beforeEach(async () => {
    vi.useRealTimers();
    useKeys.setState({ effective: bound('alt'), defaults: bound('alt'), user: [] });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root.render(createElement(PushToTalkSetting, { viewOnly: false })));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    useKeys.setState(saved);
    vi.unstubAllGlobals();
  });

  const choices = () => [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')];

  it('offers Option held or tapped twice, another key and none, and saves them as keybindings', async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({}), { status: 200 });
      }),
    );
    expect(choices().map((b) => b.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false', 'false']);
    await act(async () => choices()[1].click());
    await act(async () => choices()[3].click());
    expect(bodies).toEqual([
      [
        { key: 'alt', command: '-ai.pushToTalk' },
        { key: 'alt alt', command: 'ai.pushToTalk' },
      ],
      [{ key: 'alt', command: '-ai.pushToTalk' }],
    ]);
    // Bound elsewhere: another key, shown with its keys, recorded here.
    await act(async () =>
      useKeys.setState({ effective: bound('cmd+shift+space'), user: [{ key: 'cmd+shift+space', command: PUSH_TO_TALK }] }),
    );
    expect(choices()[2].getAttribute('aria-checked')).toBe('true');
    expect(choices()[2].textContent).toBe(keyLabel('cmd+shift+space'));
    expect(host.querySelector('.setting-badge')).not.toBeNull();
    await act(async () => choices()[2].click());
    expect(host.querySelector('.key-recorder')).not.toBeNull();
  });
});

describe('push-to-talk while a shortcut is recorded', () => {
  let host: HTMLDivElement | undefined;
  let root: Root | undefined;
  const saved = useKeys.getState();

  afterEach(async () => {
    await act(async () => root?.unmount());
    host?.remove();
    host = undefined;
    root = undefined;
    useKeys.setState(saved);
  });

  /** The AI page's dictation section, its recorder open (Other key…). */
  const openRecorder = async () => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(createElement(PushToTalkSetting, { viewOnly: false })));
    await act(async () => host!.querySelectorAll<HTMLButtonElement>('[role="radio"]')[2].click());
    return host.querySelector<HTMLElement>('.key-recorder')!;
  };

  /** Push-to-talk bound to key, and the dictation section recording
   * another: keys pressed in its recorder. */
  const recording = async (key: string) => {
    useKeys.setState({ effective: bound(key), defaults: bound('alt'), user: [{ key, command: PUSH_TO_TALK }] });
    const d = detector(bound(key));
    off = d.off;
    const rec = await openRecorder();
    expect(document.activeElement).toBe(rec);
    const press = async (type: 'keydown' | 'keyup', init: KeyboardEventInit) => {
      let ev: KeyboardEvent | undefined;
      await act(async () => void (ev = fire(type, init, rec)));
      return ev!;
    };
    const hold = (ms: number) => act(async () => void vi.advanceTimersByTime(ms));
    const tap = async () => {
      await press('keydown', { key: 'Alt', code: 'AltLeft', altKey: true });
      await hold(60);
      await press('keyup', { key: 'Alt', code: 'AltLeft' });
    };
    return { d, rec, press, hold, tap };
  };

  it('records the key bound to it instead of taking it, and takes it again once recording ends', async () => {
    const { d, rec, press } = await recording('ctrl+shift+space');
    const space = { key: ' ', code: 'Space', ctrlKey: true, shiftKey: true };
    await press('keydown', space);
    await press('keyup', space);
    expect(d.st.starts).toBe(0);
    expect(usePushToTalk.getState().mode).toBeUndefined();
    expect(rec.textContent).toBe(bindingLabel('ctrl+shift+space'));
    await press('keydown', { key: 'Escape', code: 'Escape' });
    expect(host!.querySelector('.key-recorder')).toBeNull();
    expect(fire('keydown', space).defaultPrevented).toBe(true);
    expect(d.st.starts).toBe(1);
  });

  it('records the modifier held that it listens on, without listening', async () => {
    const { d, rec, press, hold } = await recording('alt');
    await press('keydown', { key: 'Alt', code: 'AltLeft', altKey: true });
    await hold(GESTURE_HOLD_MS + 100);
    await press('keyup', { key: 'Alt', code: 'AltLeft' });
    expect(d.st.starts).toBe(0);
    expect(rec.textContent).toBe(bindingLabel('alt'));
    await press('keydown', { key: 'Escape', code: 'Escape' });
    altDown();
    vi.advanceTimersByTime(GESTURE_HOLD_MS + 10);
    expect(d.st.starts).toBe(1);
    altUp();
  });

  it('records the modifier tapped twice that it listens on, without listening', async () => {
    const { d, rec, press, hold, tap } = await recording('alt alt');
    await tap();
    await hold(100);
    await tap();
    expect(d.st.starts).toBe(0);
    expect(rec.textContent).toBe(bindingLabel('alt alt'));
    await press('keydown', { key: 'Escape', code: 'Escape' });
    vi.advanceTimersByTime(GESTURE_DOUBLE_MS + 100);
    tapAlt();
    vi.advanceTimersByTime(100);
    tapAlt();
    expect(d.st.starts).toBe(1);
  });

  it('lets a modifier held when recording starts go, so listening pauses', async () => {
    useKeys.setState({ effective: bound('alt'), defaults: bound('alt'), user: [] });
    const d = detector(bound('alt'));
    off = d.off;
    altDown();
    vi.advanceTimersByTime(GESTURE_HOLD_MS + 10);
    expect(d.st.starts).toBe(1);
    const rec = await openRecorder();
    await act(async () => void fire('keyup', { key: 'Alt', code: 'AltLeft' }, rec));
    expect(d.st.stops).toBe(1);
    expect(usePushToTalk.getState().mode).toBeUndefined();
  });
});

describe('push-to-talk’s command, wherever the keyboard is', () => {
  const toggle = vi.fn(async () => {});
  const savedKeys = useKeys.getState();
  const savedToggle = useDictation.getState().toggle;
  let offPage: () => void;
  let area: HTMLDivElement;

  /** Voice dictation with a model (on) or without. */
  const speech = (on: boolean) =>
    useSettings.setState({
      values: {
        'plugins.ai.enabled': { value: true, source: 'global' },
        'purpose.ai.speech': { value: on ? 'local/sensevoice-int8' : '', source: 'global' },
      } as never,
    });

  beforeEach(() => {
    definePlugins([aiPlugin]);
    speech(true);
    useStore.setState({ viewOnly: false });
    useDictation.setState({ toggle });
    toggle.mockClear();
    useKeys.setState({ effective: bound('ctrl+k d', 'ctrl+shift+space') });
    offPage = installPageKeys();
    area = document.createElement('div');
    area.innerHTML = [
      '<div class="pane"><div class="term-host"><textarea class="term-input"></textarea></div></div>',
      '<div class="pane"><div class="monaco-editor"><textarea class="inputarea"></textarea></div></div>',
      '<div class="pane"><textarea class="conv-input"></textarea></div>',
      '<div class="pane"><input type="password" class="secret"></div>',
    ].join('');
    document.body.append(area);
    // A terminal hands its keys to the page's matcher (TerminalView's appKey).
    area.querySelector('.term-input')!.addEventListener('keydown', (ev) => {
      if (handleKey(ev as KeyboardEvent, shellKeyContext())) ev.preventDefault();
    });
  });

  afterEach(() => {
    // A chord left open ends.
    vi.advanceTimersByTime(3100);
    offPage();
    area.remove();
    definePlugins([]);
    useKeys.setState(savedKeys);
    useDictation.setState({ toggle: savedToggle });
    useSettings.setState({ values: {} as never });
  });

  /** Ctrl+K then D where sel has the keyboard: whether the page took both,
   * and how many of them the element's own handlers saw. */
  const chord = (sel: string) => {
    const el = area.querySelector<HTMLElement>(sel)!;
    el.focus();
    let own = 0;
    const count = () => own++;
    el.addEventListener('keydown', count);
    try {
      const first = fire('keydown', { key: 'k', code: 'KeyK', ctrlKey: true }, el);
      const second = fire('keydown', { key: 'd', code: 'KeyD' }, el);
      return { taken: first.defaultPrevented && second.defaultPrevented, own };
    } finally {
      el.removeEventListener('keydown', count);
    }
  };

  it('runs a chord from a terminal, a Monaco editor and a chat composer alike', () => {
    for (const sel of ['.term-input', '.inputarea', '.conv-input']) {
      toggle.mockClear();
      const r = chord(sel);
      expect(r.taken, sel).toBe(true);
      expect(toggle, sel).toHaveBeenCalledTimes(1);
      // The editor and the composer never see the chord's keys.
      if (sel !== '.term-input') expect(r.own, sel).toBe(0);
    }
  });

  it('runs on a key a browser pane forwards', () => {
    expect(handleForwardedShortcut('ctrl+shift+space', 'terminal')).toBe(true);
    expect(toggle).toHaveBeenCalledTimes(1);
  });

  it('can run whenever dictation can', () => {
    expect(commandEnabled(PUSH_TO_TALK)).toBe(true);
    speech(false);
    expect(commandEnabled(PUSH_TO_TALK)).toBe(false);
    speech(true);
    useStore.setState({ viewOnly: true });
    expect(commandEnabled(PUSH_TO_TALK)).toBe(false);
    useStore.setState({ viewOnly: false });
    useSettings.setState({
      values: {
        'plugins.ai.enabled': { value: false, source: 'global' },
        'purpose.ai.speech': { value: 'local/x', source: 'global' },
      } as never,
    });
    expect(commandEnabled(PUSH_TO_TALK)).toBe(false);
  });

  it('is no item of the palette, whose own item starts dictation', async () => {
    useKeys.setState({
      commands: [
        { id: PUSH_TO_TALK, section: 'app', when: 'always', gestures: true },
        { id: 'x.plain', section: 'app', when: 'terminal' },
      ],
    } as never);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(Palette)));
      await act(async () => useStore.getState().setPalette('commands'));
      const labels = () => [...host.querySelectorAll('.palette-item')].map((el) => el.textContent ?? '');
      expect(labels()[0]).toContain('x.plain');
      expect(labels().some((l) => l.includes('Push-to-Talk'))).toBe(false);
      const input = host.querySelector('input')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'dictation');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(labels().some((l) => l.includes('AI: Start Dictation'))).toBe(true);
    } finally {
      await act(async () => useStore.getState().setPalette(undefined));
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('leaves editors and fields their keys when dictation is unavailable, and in a password field', () => {
    expect(chord('.secret')).toEqual({ taken: false, own: 2 });
    for (const unavailable of [() => speech(false), () => useStore.setState({ viewOnly: true })]) {
      speech(true);
      useStore.setState({ viewOnly: false });
      unavailable();
      expect(chord('.inputarea')).toEqual({ taken: false, own: 2 });
      expect(chord('.conv-input')).toEqual({ taken: false, own: 2 });
      handleForwardedShortcut('ctrl+shift+space', 'terminal');
    }
    useStore.setState({ viewOnly: false });
    expect(toggle).not.toHaveBeenCalled();
  });
});
