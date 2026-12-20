// @vitest-environment jsdom
//
// Hand to Agent and the context basket (docs/features/07-agent-native-
// workflow.md): the basket's references in this browser's storage (once
// each, bounded, followed across windows, put back by Undo); what objects
// give an agent, read when handed (a file of the agent's machine attached,
// another machine's file as its text, selected text fenced, a plugin's
// kind through its agentContext, what fails or does not fit said); the
// agents a menu offers (the plugins' at work, the terminals' agents, New
// Chat), a hand-off into a chat's draft and a paste at a terminal agent's
// prompt without Enter; the commands with their reasons; the panel's rows,
// removal and drop.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../../../../renderer/src/lib/conn', () => ({ conn: { setTheme: () => {}, retry: vi.fn(), stop: vi.fn() } }));
const files = vi.hoisted(() => ({ head: vi.fn(), list: vi.fn() }));
vi.mock('@host/files', async (orig) => ({
  ...(await orig<typeof import('@host/files')>()),
  readFileHead: files.head,
  listDir: files.list,
}));

import { APP_SLUG, storage } from '@workspace/client-core/brand';
import { commandItem, commandsFor } from '../../../../renderer/src/commands/commandItem';
import { setTerminalPreviewHost } from '@workspace/session-views/terminalPreview/host';
import { isItem, type MenuEntry, type MenuItem } from '@workspace/ui/contextMenu';
import { t } from '@host/i18n';
import { OBJECTS_MIME, encodeRefs, type ObjectRef } from '@workspace/ui/objects';
import { objectKindType } from '@workspace/ui/objectTransfer';
import { registerPane, type PaneHandle } from '@workspace/terminal/panes';
import { useStore } from '../../../../renderer/src/state/store';
import { terms } from '../../../../renderer/src/state/terms';
import { FakeHub, machineState, readyMachine, seedMachines, settle } from '@test/hub';
import { layoutOf, termTab, workspaceOf } from '@test/layout';
import type { HandContext, HandTarget, PluginDef } from '../../../../renderer/src/plugin-host/api';
import { definePlugins } from '../../../../renderer/src/plugin-host/registry';
import { basketPlugin } from '..';
import { basketExtension } from '../extension';
import { connect } from '../../extension/index';
import { messagePort } from '../../../../renderer/src/host/extensionPort';
import { BasketPanel } from '../BasketPanel';
import { fenceFor, fenced } from '@workspace/text/markdown';
import { captureContext, cut, MAX_CONTEXT, MAX_PART, readContext } from '../context';
import { handMenu, handTo, terminalTargets, terminalText } from '../hand';
import { itemLabel } from '../labels';
import {
  addToBasket,
  basketRefs,
  clearBasket,
  followOtherWindows,
  MAX_ITEMS,
  MAX_TEXT,
  reloadBasket,
  removeFromBasket,
  removeHandedRefs,
  restoreToBasket,
  useBasket,
} from '../state';

const file = (path: string, m = 'm'): ObjectRef => ({ kind: 'file', m, path });
const sel = (text: string, m = 'm'): ObjectRef => ({ kind: 'textSelection', m, text });
const signal = () => new AbortController().signal;

/** The agents of a plugin of the test, each recording what it took. */
const took: Record<string, HandContext[]> = {};
function chatTarget(id: string, label: string, m = 'm'): HandTarget {
  took[id] = [];
  return {
    id,
    m,
    label,
    async take(ctx) {
      took[id].push(ctx);
    },
  };
}
let chats: HandTarget[] = [];
let starts: HandTarget[] = [];
const processRead = vi.fn();
const chatsPlugin: PluginDef = {
  id: 'fakechat',
  title: 'chat.title',
  icon: () => null,
  enableSetting: null,
  agentTargets: { list: () => chats, start: () => starts },
  agentContext: { process: { read: processRead, label: (ref) => `proc ${ref.pid}` } },
};

let hub: FakeHub;

// jsdom has no worker realm. Use a real asynchronous MessageChannel
// and the project's extension entry on its other end.
beforeEach(async () => {
  vi.stubGlobal(
    'Worker',
    class {
      postMessage(id: string, [port]: MessagePort[]) {
        if (id !== 'basket') throw Error('unexpected extension: ' + id);
        connect(messagePort(port));
      }
      terminate() {}
    },
  );
  storage.remove('basket');
  reloadBasket();
  chats = [chatTarget('c1', 'Fix the bug · Kimi Code')];
  starts = [chatTarget('new', 'Kimi Code')];
  processRead.mockReset();
  files.head.mockReset();
  files.list.mockReset();
  definePlugins([basketPlugin, chatsPlugin]);
  hub = new FakeHub();
  hub.machine(
    'm',
    [FakeHub.term('p1', { cwd: '/src', agent: 'claude', agent_status: 'idle' }), FakeHub.term('p2', { cwd: '/tmp' })],
    layoutOf(workspaceOf([termTab('p1'), termTab('p2')], { id: 'w1w1w1w1', name: 'one', cwd: '/src' })),
  );
  hub.install();
  useStore.getState().setConnected(true);
  seedMachines([readyMachine('m', { label: 'mac', kind: 'local' }), readyMachine('gpu')], 'm');
  hub.model.subscribe('m');
  await settle();
  setTerminalPreviewHost({ record: (m, a) => terms.terminal(m, a) });
  useStore.setState({ toasts: [] });
});

afterEach(() => {
  basketExtension.dispose();
  vi.unstubAllGlobals();
});

const toasts = () => useStore.getState().toasts.map((x) => x.msg);
const items = (entries: MenuEntry[]): MenuItem[] => entries.filter(isItem);

describe('the basket', () => {
  it('keeps each reference once, in this browser, in the order added', async () => {
    expect(await addToBasket([file('/a'), sel('hello'), file('/a')])).toEqual({ added: 2, already: 1, dropped: 0 });
    expect(await addToBasket([file('/a')])).toEqual({ added: 0, already: 1, dropped: 0 });
    expect(basketRefs()).toEqual([file('/a'), sel('hello')]);
    // What another window or a reload reads.
    useBasket.setState({ items: [] });
    reloadBasket();
    expect(basketRefs()).toEqual([file('/a'), sel('hello')]);
  });

  it('drops what is not a reference when it reads the storage', () => {
    storage.set(
      'basket',
      JSON.stringify({
        v: 1,
        items: [{ ref: { kind: 'file', m: 'm', path: '/ok' }, at: 1 }, { ref: { kind: 'nope' }, at: 2 }, { ref: file('/x') }],
      }),
    );
    reloadBasket();
    expect(basketRefs()).toEqual([file('/ok')]);
    storage.set('basket', 'not json');
    reloadBasket();
    expect(basketRefs()).toEqual([]);
  });

  it('keeps its newest items within its bounds', async () => {
    const many = Array.from({ length: MAX_ITEMS + 5 }, (_, i) => file(`/f${i}`));
    expect(await addToBasket(many)).toEqual({ added: MAX_ITEMS + 5, already: 0, dropped: 5 });
    expect(basketRefs()[0]).toEqual(file('/f5'));
    await clearBasket();
    await addToBasket([sel('x'.repeat(MAX_TEXT - 10)), sel('y'.repeat(20))]);
    expect(basketRefs()).toEqual([sel('y'.repeat(20))]);
  });

  it('puts back what was taken out where it was', async () => {
    await addToBasket([file('/a')]);
    await addToBasket([file('/b')]);
    await addToBasket([file('/c')]);
    const gone = await removeFromBasket([file('/b')]);
    expect(basketRefs()).toEqual([file('/a'), file('/c')]);
    await restoreToBasket(gone);
    expect(basketRefs()).toEqual([file('/a'), file('/b'), file('/c')]);
  });

  it('keeps a newly collected copy when an earlier handoff finishes and drops queued edits on deactivation', async () => {
    const ref = file('/same');
    await addToBasket([ref]);
    const cleared = clearBasket();
    const added = addToBasket([file('/same')]);
    const taken = removeHandedRefs([ref]);
    await Promise.all([cleared, added, taken]);
    expect(await taken).toEqual([]);
    expect(basketRefs()).toEqual([ref]);
    const edit = addToBasket([file('/late')]);
    basketExtension.dispose();
    await expect(edit).rejects.toThrow();
    reloadBasket();
    expect(basketRefs()).toEqual([ref]);
  });

  it("follows another window's changes", () => {
    const stop = followOtherWindows();
    storage.set('basket', JSON.stringify({ v: 1, items: [{ ref: file('/other'), at: 1 }] }));
    window.dispatchEvent(new StorageEvent('storage', { key: `${APP_SLUG}.basket` }));
    expect(basketRefs()).toEqual([file('/other')]);
    stop();
  });
});

describe('what objects give an agent', () => {
  it('fences text longer than any run of backticks in it, and cuts what is too long', () => {
    expect(fenceFor('')).toBe('```');
    expect(fenceFor('inline `one` and ``two``')).toBe('```');
    expect(fenceFor('a ``` b')).toBe('````');
    expect(fenceFor('a ``` b ````` c ````')).toBe('``````');
    expect(fenced('')).toBe('```\n\n```');
    expect(fenced('a ``` b')).toBe('````\na ``` b\n````');
    expect(fenced('x\n\n', 'diff')).toBe('```diff\nx\n```');
    expect(cut('abcdef', 3)).toBe(`abc\n${t('basket.context.cut', { size: '3 B' })}`);
  });

  it("attaches a file of the agent's machine, and gives the text of another machine's", async () => {
    files.head.mockResolvedValueOnce(new TextEncoder().encode('print(1)\n'));
    const { context, failed } = await readContext(
      captureContext([file('/src/a.ts'), file('/r/b.py', 'gpu'), { kind: 'dir', m: 'm', path: '/src' }]),
      'm',
      signal(),
    );
    expect(failed).toEqual([]);
    expect(context.files).toEqual([{ path: '/src/a.ts' }, { path: '/src', isDir: true }]);
    expect(context.text).toBe(
      `${t('basket.context.file', { path: t('basket.context.at', { what: '`/r/b.py`', machine: 'gpu' }) })}\n\`\`\`py\nprint(1)\n\`\`\``,
    );
  });

  it("says another machine's binary file is left out, and lists its folders", async () => {
    files.head.mockResolvedValueOnce(new Uint8Array([1, 0, 2]));
    files.list.mockResolvedValueOnce({
      dir: {},
      entries: [
        { name: 'b', is_dir: false },
        { name: 'a', is_dir: true },
      ],
    });
    const { context } = await readContext(captureContext([file('/bin/x', 'gpu'), { kind: 'dir', m: 'gpu', path: '/r' }]), 'm', signal());
    expect(context.text).toContain(t('basket.context.fileBinary', { path: t('basket.context.at', { what: '`/bin/x`', machine: 'gpu' }) }));
    expect(context.text).toContain('```\na/\nb\n```');
  });

  it("gives selected text, a terminal's screen, and what a plugin's kind gives", async () => {
    processRead.mockResolvedValueOnce({ text: 'process 42' });
    const { context, failed } = await readContext(
      captureContext([sel('npm ERR! missing'), { kind: 'terminal', m: 'm', terminal: 'p2' }, { kind: 'process', m: 'm', pid: 42 }]),
      'm',
      signal(),
    );
    expect(failed).toEqual([]);
    expect(context.text).toContain(`${t('basket.context.selection')}\n\`\`\`\nnpm ERR! missing\n\`\`\``);
    // A terminal whose screen this window does not show says so.
    expect(context.text).toContain(t('basket.context.terminalHidden', { name: 'zsh' }).slice(0, 9));
    expect(context.text).toContain('process 42');
    expect(processRead).toHaveBeenCalledWith({ kind: 'process', m: 'm', pid: 42 }, expect.objectContaining({ target: 'm' }));
  });

  it('says what it could not read, and leaves out what does not fit', async () => {
    processRead.mockRejectedValueOnce(new Error('machine offline'));
    processRead.mockResolvedValueOnce(undefined);
    // Each selection gives at most MAX_PART: more of them than fit together.
    const big = Array.from({ length: Math.ceil(MAX_CONTEXT / MAX_PART) + 1 }, (_, i) => sel(`${i}`.repeat(MAX_PART)));
    const r = await readContext(
      captureContext([{ kind: 'process', m: 'm', pid: 1 }, { kind: 'process', m: 'm', pid: 2 }, { kind: 'machine', m: 'm' }, ...big]),
      'm',
      signal(),
    );
    expect(r.failed.map((f) => f.why)).toEqual(['machine offline', t('basket.reason.gone'), t('basket.reason.cannotHand')]);
    expect(r.left).toBeGreaterThan(0);
  });
});

describe('handing to an agent', () => {
  it('lists the chats at work, the terminals with agents, and New Chat', () => {
    const menu = handMenu([file('/src/a.ts')]);
    const labels = items(menu).map((i) => i.label);
    expect(labels[0]).toBe('Fix the bug · Kimi Code');
    expect(labels).toContain(t('basket.terminalAgent', { agent: 'Claude Code', terminal: 'zsh' }));
    const fresh = items(menu).find((i) => i.label === t('basket.newChat'));
    expect(items(fresh!.submenu!).map((i) => i.label)).toEqual(['Kimi Code']);
    // Only the terminal that has an agent.
    expect(terminalTargets().map((x) => x.id)).toEqual(['terminal:m\np1']);
  });

  it('says when no agent is at work and none can start', () => {
    chats = [];
    starts = [];
    // The terminal's agent is on a machine no longer connected.
    seedMachines([machineState('m', { label: 'mac', kind: 'local', status: 'error' })]);
    expect(handMenu([file('/a')])).toEqual([{ label: t('basket.noAgents'), disabled: true }]);
  });

  it("puts the context in the agent's composer and says so", async () => {
    expect(await handTo([file('/src/a.ts'), sel('boom')], chats[0])).toBe(true);
    expect(took.c1).toEqual([{ text: `${t('basket.context.selection')}\n\`\`\`\nboom\n\`\`\``, files: [{ path: '/src/a.ts' }] }]);
    expect(toasts()).toContain(t('basket.handed', { agent: 'Fix the bug · Kimi Code' }));
  });

  it('says why an agent could not take it, and nothing when it said so itself', async () => {
    const failing = { ...chats[0], take: () => Promise.reject(new Error('gone away')) };
    expect(await handTo([sel('x')], failing)).toBe(false);
    expect(toasts()).toContain(t('basket.handFailed', { agent: failing.label, error: 'gone away' }));
    useStore.setState({ toasts: [] });
    expect(await handTo([sel('x')], { ...failing, take: () => Promise.reject(new Error('')) })).toBe(false);
    expect(toasts()).toEqual([]);
  });

  it('drops a completed source replaced while another source is still reading', async () => {
    files.head.mockResolvedValueOnce(new TextEncoder().encode('old machine'));
    let finish!: () => void;
    processRead.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve({ text: 'valid' });
      }),
    );
    const taken = vi.fn();
    const pending = handTo([file('/remote', 'gpu'), { kind: 'process', m: 'm', pid: 42 }], chats[0], taken);
    await vi.waitFor(() => expect(processRead).toHaveBeenCalled());
    const state = useStore.getState();
    const gpu = state.machines.gpu;
    state.setMachines([state.machines.m]);
    state.upsertMachine(gpu);
    finish();
    expect(await pending).toBe(true);
    expect(took.c1).toEqual([{ text: 'valid', files: [] }]);
    expect(taken).not.toHaveBeenCalled();
  });

  it('does not paste after the agent session changes while its pane mounts', async () => {
    const pending = handTo([sel('line')], terminalTargets()[0]);
    await settle();
    hub.push({ t: 'snapshot', m: 'm', terminals: [FakeHub.term('p1', { agent: 'claude', agent_session: 'other' })] });
    await settle();
    const paste = vi.fn();
    const off = registerPane('m', 'p1', { focus: vi.fn(), type: vi.fn(), paste, openFind: vi.fn(), screenText: () => '$ ' });
    try {
      expect(await pending).toBe(false);
      expect(paste).not.toHaveBeenCalled();
    } finally {
      off();
    }
  });

  it("pastes at a terminal agent's prompt, without Enter", async () => {
    const paste = vi.fn();
    const handle: PaneHandle = { focus: vi.fn(), type: vi.fn(), paste, openFind: vi.fn(), screenText: () => '$ ', canSend: () => true };
    const off = registerPane('m', 'p1', handle);
    const target = terminalTargets()[0];
    useStore.getState().selectMachine('gpu');
    expect(await handTo([file('/src/a.ts'), sel('line')], target)).toBe(true);
    expect(paste).toHaveBeenCalledWith(`/src/a.ts\n\n${t('basket.context.selection')}\n\`\`\`\nline\n\`\`\``);
    expect(handle.type).not.toHaveBeenCalled();
    off();
  });

  it("refuses a terminal agent that waits for the user's answer", async () => {
    hub = new FakeHub();
    hub.machine(
      'm',
      [FakeHub.term('p1', { cwd: '/src', agent: 'claude', agent_status: 'blocked' })],
      layoutOf(workspaceOf([termTab('p1')], { id: 'w1w1w1w1', name: 'one', cwd: '/src' })),
    );
    hub.install();
    hub.model.subscribe('m');
    await settle();
    const paste = vi.fn();
    const off = registerPane('m', 'p1', {
      focus: vi.fn(),
      type: vi.fn(),
      paste,
      openFind: vi.fn(),
      screenText: () => '',
      canSend: () => true,
    });
    expect(await handTo([sel('x')], terminalTargets()[0])).toBe(false);
    expect(paste).not.toHaveBeenCalled();
    expect(toasts()[0]).toContain(t('terminalPreview.sendBlocked'));
    off();
  });

  it('names what goes to a terminal: the paths, then the text', () => {
    expect(terminalText({ text: 'hi', files: [{ path: '/a' }, { path: '/b', isDir: true }] })).toBe('/a\n/b\n\nhi');
    expect(terminalText({ text: '', files: [] })).toBe('');
  });
});

describe('the commands', () => {
  it('offers Hand to Agent and Add to Basket for the kinds an agent takes', () => {
    expect(commandsFor([file('/a')])).toEqual(expect.arrayContaining(['agent.handTo', 'basket.add']));
    expect(commandsFor([{ kind: 'machine', m: 'm' }])).not.toContain('agent.handTo');
    expect(commandsFor([{ kind: 'variable', m: '', name: 'KEY' }])).not.toContain('basket.add');
    const item = commandItem('agent.handTo', [file('/a'), sel('x')]);
    expect(item.label).toBe(t('basket.handToMany', { n: 2 }));
    expect(items(item.submenu!)[0].label).toBe('Fix the bug · Kimi Code');
  });

  it('says why they cannot act', async () => {
    await addToBasket([file('/a')]);
    expect(commandItem('basket.add', [file('/a')])).toMatchObject({
      disabled: true,
      disabledReason: { text: t('basket.reason.inBasket') },
    });
    await clearBasket();
    expect(commandItem('basket.handTo')).toMatchObject({ disabled: true, disabledReason: { text: t('basket.reason.empty') } });
    expect(commandItem('basket.clear')).toMatchObject({ disabled: true });
  });

  it('empties the basket once it was handed, with Undo', async () => {
    await addToBasket([file('/src/a.ts'), sel('x')]);
    const item = commandItem('basket.handTo');
    items(item.submenu!)[0].run!();
    await vi.waitFor(() => expect(basketRefs()).toEqual([]));
    expect(took.c1).toHaveLength(1);
    const undo = useStore.getState().toasts.find((x) => x.msg === t('basket.handedBasket', { agent: 'Fix the bug · Kimi Code' }));
    undo!.action!.run();
    await vi.waitFor(() => expect(basketRefs()).toHaveLength(2));
  });

  it('adds to the basket, saying so while its panel is out of sight', async () => {
    commandItem('basket.add', [file('/a'), file('/b')]).run!();
    await vi.waitFor(() => expect(basketRefs()).toEqual([file('/a'), file('/b')]));
    expect(toasts()).toContain(t('basket.addedMany', { n: 2 }));
    commandItem('basket.clear').run!();
    await vi.waitFor(() => expect(basketRefs()).toEqual([]));
  });
});

describe('the panel', () => {
  let root: Root;
  let host: HTMLDivElement;
  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('lists what was collected; a row is taken out with Undo', async () => {
    await addToBasket([
      file('/src/a.ts'),
      { kind: 'gitChange', m: 'm', repo: '/src', path: 'lib/b.ts', staged: true },
      { kind: 'process', m: 'm', pid: 7 },
    ]);
    act(() => root.render(createElement(BasketPanel)));
    const rows = () => [...host.querySelectorAll('[data-basket-kind]')].map((r) => r.textContent);
    expect(rows()).toEqual([
      `a.ts${itemLabel(file('/src/a.ts')).meta}`,
      `b.ts${t('basket.kind.staged')} · src/lib · mac`,
      `proc 7${t('basket.kind.pid', { pid: 7 })} · mac`,
    ]);
    const remove = host.querySelector<HTMLButtonElement>(`button[aria-label="${t('basket.removeNamed', { name: 'a.ts' })}"]`)!;
    await act(async () => {
      remove.click();
      await vi.waitFor(() => expect(basketRefs()).toHaveLength(2));
    });
    expect(toasts()).toContain(t('basket.removed', { n: 1 }));
  });

  it('takes objects an agent takes dropped on it, saying what it does; others pass it by', async () => {
    act(() => root.render(createElement(BasketPanel)));
    const panel = host.querySelector('[data-basket]')!;
    /** A drag from another window: its kinds, its references at the drop. */
    const drag = (refs: ObjectRef[]) => {
      const data = encodeRefs(refs);
      const types = [OBJECTS_MIME, ...new Set(refs.map((r) => objectKindType(r.kind)))];
      return { types, getData: (k: string) => (k === OBJECTS_MIME ? data : ''), dropEffect: 'none' };
    };
    const fire = (type: string, dt: unknown) => {
      const ev = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'dataTransfer', { value: dt });
      act(() => void panel.dispatchEvent(ev));
      return ev;
    };
    // A machine is no context: the drag passes the basket by.
    const machine = drag([file('/x'), { kind: 'machine', m: 'm' }]);
    fire('dragover', machine);
    expect(panel.getAttribute('data-drop')).toBeNull();
    fire('drop', machine);
    expect(basketRefs()).toEqual([]);
    const files = drag([file('/dropped')]);
    expect(fire('dragover', files).defaultPrevented).toBe(true);
    expect(panel.getAttribute('data-drop')).toBe('accept');
    expect(document.querySelector('.ui-drop-hint')?.textContent).toBe(t('basket.dropHint'));
    await act(async () => {
      expect(fire('drop', files).defaultPrevented).toBe(true);
      await vi.waitFor(() => expect(basketRefs()).toEqual([file('/dropped')]));
    });
    expect(panel.getAttribute('data-drop')).toBeNull();
  });
});
